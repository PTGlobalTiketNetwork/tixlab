import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { BannerService } from '../../services/bannerService';
import { Banner, ViewMode, ToastMessage } from '../../types/banner';
import { MainContent } from '../components/MainContent';
import { InspectorPanel } from '../components/InspectorPanel';
import { itemNoun, canDeleteBanner } from '../utils/itemNoun';
import { DeleteModal } from '../components/DeleteModal';
import { useParams, useNavigate, useSearchParams, useLocation } from 'react-router-dom';
import { Session } from '@supabase/supabase-js';
import { supabase } from '../../utils/supabase/client';
import { toast } from 'sonner';
import { TiketSnackbar } from '../components/ui/TiketSnackbar';
import { useAllBannersPresence } from '../../hooks/useAllBannersPresence';
import { getUserDisplayName, getUserAvatarUrl } from '../utils/userDisplay';
import { OffscreenBannerRenderer, OffscreenBannerRendererHandle } from '../components/OffscreenBannerRenderer';
import { handoffStore } from '../../utils/indexedDB';
import { buildDlpZipManifest, dlpZipBaseName, buildTtdZipParams, listSetBanners } from '../utils/bannerCapture';
import { TiketTabs } from '../components/ui/TiketTabs';
import { DATA_CHANGED_EVENT } from '../components/NotificationBell';
import { getBannerCategory } from '../components/CategoryBadge';
import { useAccess } from '../../context/AccessContext';
import { canExport, canPublish, requiresApproval, approvalTabOf, isMyDraft, APPROVAL_TABS, APPROVAL_CATEGORIES, type ApprovalTab } from '../../utils/approvalPolicy';
import { needsMigration, SETTINGS_VERSION } from '../components/create-banner/settingsVersion';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../components/ui/alert-dialog';

function withPreviewCacheBust(url: string, cacheBuster: string | number) {
  if (url.startsWith('data:') || url.startsWith('blob:')) return url;
  return `${url}${url.includes('?') ? '&' : '?'}t=${cacheBuster}`;
}

function getInspectorPreviewUrl(banner: Banner): string | null {
  const formData = banner.form_data as any;
  const rawUrl = formData?.keyVisualUrl || banner.imageUrl || null;
  if (!rawUrl) return null;

  const cacheBuster = banner.updatedAt ? new Date(banner.updatedAt).getTime() : banner.id;
  return withPreviewCacheBust(rawUrl, cacheBuster);
}

// Locked name prefixes: "<Vertical> - " (Promo Banner, DLP Assets) and "To Do - " (TTD Promo Asset).
const RENAME_PREFIX_RE = /^(General|Accom|Hotel|Flight|Transport|NFT|ToDos|Event|To Do) - /;

interface BannerListPageProps {
  session: Session | null;
  searchQuery: string;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  verticalFilter: string[];
  onVerticalFilterChange: (filter: string[]) => void;
  ratioFilter: string[];
  onRatioFilterChange: (filter: string[]) => void;
  sortBy: string;
  onSortChange: (sort: string) => void;
  isSidebarCollapsed: boolean;
  onDataChange?: () => void;
}

const TTD_TEMPLATE_OPTIONS = ['Gradient', '2 Highlight', '3 Highlight'];
// TTD projects stamp the same template on every banner in form_data.ttd; missing = Gradient
const getTtdTemplateLabel = (b: Banner) => {
  const fd = (b as any).form_data;
  const t = fd?.ttd?.banner2x1?.ttdTemplate ?? fd?.ttd?.banner3x1?.ttdTemplate ?? fd?.ttd?.banner5x1?.ttdTemplate ?? fd?.ttdTemplate;
  return t === 'highlight-2' ? '2 Highlight' : t === 'highlight-3' ? '3 Highlight' : 'Gradient';
};

const VERTICAL_FILTER_OPTIONS = ['General', 'Accom', 'Flight', 'NFT', 'ToDos', 'Event'];
// Banners saved before the split still say "Transport": they show up under Flight
const normalizeVertical = (product?: string) => (product === 'Transport' ? 'Flight' : (product === 'Hotel' || product === 'Accommodation') ? 'Accom' : (product || ''));

export function BannerListPage({ 
  session, 
  searchQuery,
  viewMode,
  onViewModeChange,
  verticalFilter,
  onVerticalFilterChange,
  ratioFilter,
  onRatioFilterChange,
  sortBy,
  onSortChange,
  isSidebarCollapsed,
  onDataChange
}: BannerListPageProps) {
  const { category: categorySlug } = useParams<{ category: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const highlightId = searchParams.get('highlight');
  const navigate = useNavigate();

  const handleHighlightHandled = useCallback(() => {
    setSearchParams(prev => {
      if (!prev.has('highlight')) return prev;
      const next = new URLSearchParams(prev);
      next.delete('highlight');
      return next;
    }, { replace: true });
  }, [setSearchParams]);
  
  const [banners, setBanners] = useState<Banner[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [selectedBannerId, setSelectedBannerId] = useState<string | null>(null);
  const [selectedBannerIds, setSelectedBannerIds] = useState<Set<string>>(() => new Set());
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [migrateTarget, setMigrateTarget] = useState<{ banner: Banner; version?: number } | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [bannerToDelete, setBannerToDelete] = useState<Banner | null>(null);
  const [bannersToDelete, setBannersToDelete] = useState<Banner[]>([]);
  const [preloadedPreviewUrls, setPreloadedPreviewUrls] = useState<Set<string>>(() => new Set());
  const offscreenRendererRef = useRef<OffscreenBannerRendererHandle>(null);

  // Map slug to Category Name
  const categoryMap: Record<string, string> = {
    'promo-banner': 'Promo Banner',
    'homepage-promo-banner': 'Homepage Promo Banner',
    'hero-landing-page-header': 'Hero Landing Page Header',
    'product-entry-point': 'Product Entry Point',
    'dlp-assets': 'DLP Assets',
    'ttd-promo-asset': 'TTD Promo Asset',
    'drafts': 'Drafts',
    'approval': 'Approval'
  };

  const activeCategory = categorySlug ? categoryMap[categorySlug] : 'Promo Banner';
  const isDraftsPage = activeCategory === 'Drafts';
  const isApprovalPage = activeCategory === 'Approval';
  // Drafts and Approval list work in progress across categories (not published banners of one category)
  const isWorkPage = isDraftsPage || isApprovalPage;
  const isTtdPage = activeCategory === 'TTD Promo Asset';
  const [templateFilter, setTemplateFilter] = useState<string[]>([]);
  useEffect(() => { setTemplateFilter([]); }, [categorySlug]);

  // Drafts / Approval pages: category chip ('all' or a category name)
  const DRAFT_TAB_CATEGORIES = ['Promo Banner', 'Product Entry Point', 'DLP Assets', 'TTD Promo Asset'];
  const [categoryFilter, setCategoryFilter] = useState<string[]>([]); // empty = all
  useEffect(() => { setCategoryFilter([]); }, [categorySlug]);

  // Illustrator approval (TTD Promo Asset)
  const { isAdmin, userId, illustratorCategories, approvalSettings, devModeActive, loading: accessLoading } = useAccess();
  const approvalActor = useMemo(() => ({ isAdmin, illustratorCategories }), [isAdmin, illustratorCategories]);
  const isIllustrator = illustratorCategories.length > 0;
  const myId = session?.user?.id;
  // Drafts: my drafts (incl. sent back with "Request changes"). Approval: to review (illustrators) / my submitted / my approved.
  // Same rules as the sidebar counts in App.tsx (utils/approvalPolicy.ts).
  const isInProgress = (b: Banner) =>
    isDraftsPage ? isMyDraft(b, myId) : isApprovalPage ? approvalTabOf(b, myId, approvalActor) !== null : false;
  // Approval tab lives in the URL (?tab=) so notifications and "Submit for approval" can open the right one
  const tabParam = searchParams.get('tab') as ApprovalTab | null;
  const approvalCounts = useMemo(() => {
    const counts: Record<ApprovalTab, number> = { to_review: 0, changes: 0, submitted: 0, approved: 0 };
    banners.forEach(b => { const tab = approvalTabOf(b, myId, approvalActor); if (tab) counts[tab]++; });
    return counts;
  }, [banners, myId, approvalActor]);
  // Tabs that make sense for me: "To review" for illustrators; "Submitted" / "Approved" for people who have to submit
  // (admins and illustrators skip the gate, so they never submit). A tab that has items is always shown.
  const mustSubmitSomewhere = APPROVAL_CATEGORIES.some(cat => requiresApproval(cat, approvalActor, approvalSettings));
  // "Approved" only holds assets approved before approving started to publish them, so it shows only when it has items
  const visibleApprovalTabs = APPROVAL_TABS.filter(t =>
    approvalCounts[t.id] > 0 || (t.id === 'to_review' || t.id === 'changes' ? isIllustrator : t.id === 'submitted' ? mustSubmitSomewhere : false));
  const approvalTab: ApprovalTab = (() => {
    const allowed = visibleApprovalTabs.map(t => t.id);
    if (tabParam && allowed.includes(tabParam)) return tabParam;
    // Default: the first tab that has something in it (an illustrator lands on To review when there is work)
    return allowed.find(id => approvalCounts[id] > 0) || allowed[0] || 'to_review';
  })();
  const setApprovalTab = (tab: string) => {
    setSearchParams(prev => { const next = new URLSearchParams(prev); next.set('tab', tab); return next; }, { replace: true });
  };
  const canExportBanner = (b: Banner) => canExport(b, approvalActor, approvalSettings);

  // Load Banners
  useEffect(() => {
    if (session?.user?.id) {
      loadBanners();

      // Realtime Subscription (Broadcast Channel)
      const channel = supabase
        .channel('banner_updates')
        .on(
          'broadcast',
          { event: 'NEW_VERSION_SAVED' },
          async (event) => {
             const { bannerId } = event.payload;
             if (bannerId) {
                 // Fetch the latest data because broadcast payload doesn't contain full record
                 const latestBanner = await BannerService.getBanner(bannerId);
                 if (latestBanner) {
                     handleRealtimeUpdate(latestBanner);
                 }
             }
          }
        )
        .subscribe();

      return () => {
        supabase.removeChannel(channel);
      };
    }
  }, [session?.user?.id]);

  // Test records are only visible once Dev mode status is known: reload the list when it changes
  const firstDevModeRun = useRef(true);
  useEffect(() => {
    if (accessLoading) return;
    if (firstDevModeRun.current) { firstDevModeRun.current = false; }
    if (session?.user?.id) loadBanners();
  }, [devModeActive, accessLoading]);

  // This page is one component for every list (categories, Drafts, Approval): reload on every navigation
  // (menu click, notification click) so an asset approved / published meanwhile shows without a page refresh
  const location = useLocation();
  const firstNavigation = useRef(true);
  useEffect(() => {
    if (firstNavigation.current) { firstNavigation.current = false; return; }
    if (session?.user?.id) loadBanners();
  }, [location.key]);
  // Something changed for me on the server (the notification bell got a realtime ping): refresh in place
  useEffect(() => {
    const onChanged = () => { if (session?.user?.id) loadBanners(); };
    window.addEventListener(DATA_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(DATA_CHANGED_EVENT, onChanged);
  }, [session?.user?.id]);

  const handleRealtimeUpdate = (updatedBanner: Banner) => {
      // Mark as syncing for visual feedback
      const bannerWithSyncState: Banner = {
          ...updatedBanner,
          isSyncing: true
      };

      setBanners(prevBanners => {
          const index = prevBanners.findIndex(b => b.id === bannerWithSyncState.id);
          
          // If it's a new banner (not in list), should we add it?
          // The requirements focused on "sync banner changes", but adding new ones is nice.
          // However, we might be in a filtered view (e.g. Drafts).
          // Let's stick to updating existing ones for now to avoid view-logic complexity.
          if (index === -1) return prevBanners;

          const isFromOtherUser = bannerWithSyncState.lastEditedById !== session?.user?.id;
          
          if (isFromOtherUser) {
              toast.custom((id) => (
                   <TiketSnackbar
                       id={id}
                       message={`${bannerWithSyncState.lastEditedByName || 'Someone'} saved a new version of ${bannerWithSyncState.name}.`}
                   />
               ));
          }

          const newBanners = [...prevBanners];
          newBanners[index] = bannerWithSyncState;
          return newBanners;
      });

      // Clear syncing state after 2 seconds
      setTimeout(() => {
          setBanners(prev => prev.map(b => 
              b.id === bannerWithSyncState.id ? { ...b, isSyncing: false } : b
          ));
      }, 2000);
  };

  const hasLoadedRef = useRef(false);
  const loadBanners = async () => {
    try {
      // Skeleton only for the first load; later reloads keep showing the current list until the new one arrives
      if (!hasLoadedRef.current) setIsLoading(true);
      const data = await BannerService.listBanners();
      setBanners(data);
      hasLoadedRef.current = true;
    } catch (error) {
      console.error('Failed to load banners:', error);
      toast.custom((id) => (
            <TiketSnackbar
                id={id}
                message="Failed to load banners"
                variant="error"
            />
      ));
    } finally {
      setIsLoading(false);
    }
  };

  // Filter Banners
  const filteredBanners = useMemo(() => {
    let filtered = [...banners];

    if (isWorkPage) {
      filtered = filtered.filter(isInProgress);
      if (isApprovalPage) filtered = filtered.filter(b => approvalTabOf(b, myId, approvalActor) === approvalTab);
      if (categoryFilter.length > 0) {
        filtered = filtered.filter(b => categoryFilter.includes(getBannerCategory(b)));
      }
    } else {
      filtered = filtered.filter(b => b.status === 'published');
      if (activeCategory) {
         filtered = filtered.filter(b => b.category === activeCategory);
      }
    }

    // Search filter
    if (searchQuery.trim()) {
      filtered = filtered.filter(banner =>
        banner.name.toLowerCase().includes(searchQuery.toLowerCase())
      );
    }
    
    // TTD Promo Asset: template filter replaces the Product/Ratio filters
    if (isTtdPage) {
        if (templateFilter.length > 0) filtered = filtered.filter(b => templateFilter.includes(getTtdTemplateLabel(b)));
    }

    // Filter by Vertical (Product)
    if (!isTtdPage && verticalFilter.length > 0) {
        filtered = filtered.filter(b => verticalFilter.includes(normalizeVertical(b.product)));
    }

    // Filter by Ratio (using form_data.bannerRatio)
    if (!isTtdPage && ratioFilter.length > 0) {
        filtered = filtered.filter(b => {
            const formData = (b as any).form_data;
            return !!formData?.bannerRatio && ratioFilter.includes(formData.bannerRatio);
        });
    }

    // Sort
    filtered.sort((a, b) => {
        switch (sortBy) {
            case 'created_at_desc':
                return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
            case 'created_at_asc':
                return new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();
            case 'updated_at_desc':
                return new Date(b.updatedAt || b.createdAt || 0).getTime() - new Date(a.updatedAt || a.createdAt || 0).getTime();
            case 'name_asc':
                return a.name.localeCompare(b.name);
            case 'name_desc':
                return b.name.localeCompare(a.name);
            case 'product_asc':
                return (a.product || '').localeCompare(b.product || '');
            default:
                return 0;
        }
    });

    return filtered;
  }, [banners, searchQuery, activeCategory, session, verticalFilter, ratioFilter, sortBy, categoryFilter, isTtdPage, templateFilter, approvalTab, approvalActor, isWorkPage, isApprovalPage, myId]);

  // DYNAMIC FACETING: Extract unique ratios and verticals from CURRENT page category
  const { availableRatios, availableVerticals } = useMemo(() => {
    let baseBanners = [...banners];
    
    // Filter by category first (before applying user filters)
    if (isWorkPage) {
      baseBanners = baseBanners.filter(isInProgress);
    } else {
      baseBanners = baseBanners.filter(b => b.status === 'published');
      if (activeCategory) {
         baseBanners = baseBanners.filter(b => b.category === activeCategory);
      }
    }
    
    // Extract unique ratios from form_data
    const ratiosSet = new Set<string>();
    baseBanners.forEach(b => {
      const formData = (b as any).form_data;
      if (formData?.bannerRatio) {
        ratiosSet.add(formData.bannerRatio);
      }
    });
    
    // Verticals are a fixed list (same as the create form); legacy "Transport" was split into Flight and NFT
    return {
      availableRatios: Array.from(ratiosSet).sort(),
      availableVerticals: VERTICAL_FILTER_OPTIONS
    };
  }, [banners, activeCategory, session]);

  useEffect(() => {
    const urls = Array.from(
      new Set(filteredBanners.map(getInspectorPreviewUrl).filter(Boolean) as string[]),
    );

    if (urls.length === 0) return;

    let cancelled = false;
    const timers: number[] = [];

    urls.forEach((url, index) => {
      const preload = () => {
        if (cancelled) return;

        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
          if (cancelled) return;
          setPreloadedPreviewUrls(prev => {
            if (prev.has(url)) return prev;
            const next = new Set(prev);
            next.add(url);
            return next;
          });
        };
        img.onerror = () => {
          if (cancelled) return;
          setPreloadedPreviewUrls(prev => {
            if (!prev.has(url)) return prev;
            const next = new Set(prev);
            next.delete(url);
            return next;
          });
        };
        img.src = url;
      };

      // Start the first screenful immediately, then lightly stagger the rest.
      if (index < 12) {
        preload();
      } else {
        const timer = window.setTimeout(preload, (index - 11) * 120);
        timers.push(timer);
      }
    });

    return () => {
      cancelled = true;
      timers.forEach(window.clearTimeout);
    };
  }, [filteredBanners]);

  // Keyboard shortcuts for multi-select
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (selectedBannerIds.size < 2) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.key === 'Escape') {
        e.preventDefault();
        clearMultiSelect();
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        const bulk = banners.filter(b => selectedBannerIds.has(b.id) && canDeleteBanner(b, userId ?? undefined, isAdmin));
        if (bulk.length > 0) {
          setBannerToDelete(null);
          setBannersToDelete(bulk);
          setDeleteModalOpen(true);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedBannerIds, banners, userId, isAdmin]);

  // Duplicate an old-settings banner into a new draft on the current settings, then open that copy for editing.
  // The original is left untouched (and is not editable), so nothing already published changes.
  const migrateAndEdit = async (banner: Banner) => {
    try {
      const newId = crypto.randomUUID();
      const newName = `${banner.name}_v2`;
      await BannerService.saveBanner({
        id: newId,
        name: newName,
        category: banner.category,
        status: 'draft',
        form_data: { ...banner.form_data, bannerName: newName, settingsVersion: SETTINGS_VERSION },
        created_by: session!.user.id,
        image_url_en: banner.imageUrl,
        image_url_id: banner.imageUrl,
        product: banner.product,
        metadata: { dimension: banner.dimension, fileSize: banner.fileSize },
      } as any);
      const slug = Object.keys(categoryMap).find((key) => categoryMap[key] === banner.category) || 'promo-banner';
      await loadBanners();
      onDataChange?.();
      navigate(`/banners/${slug}/create?edit=${newId}`);
    } catch (error) {
      console.error('Migrate failed', error);
      toast.custom((id) => <TiketSnackbar id={id} message="Failed to create the migrated copy" variant="error" />);
    }
  };

  const handleEdit = (banner: Banner, version?: number) => {
    if (needsMigration(banner.form_data, banner.category)) {
      setMigrateTarget({ banner, version });
      return;
    }
    if (banner.status === 'draft' || banner.form_data) {
        // Construct edit URL
        const slug = Object.keys(categoryMap).find(key => categoryMap[key] === getBannerCategory(banner));
        let url = '';
        if (slug) {
            url = `/banners/${slug}/create?edit=${banner.id}`;
        } else {
             // Fallback?
             url = `/banners/promo-banner/create?edit=${banner.id}`;
        }
        
        if (version) {
            url += `&version=${version}`;
        }
        
        navigate(url);
    } else {
        toast.custom((id) => (
            <TiketSnackbar
                id={id}
                message="Edit feature for published banners coming soon!"
            />
        ));
    }
  };

  const handleDeleteClick = (banner: Banner) => {
    if (!canDeleteBanner(banner, userId ?? undefined, isAdmin)) {
      toast.custom((id) => <TiketSnackbar id={id} message={`Only the creator or an admin can delete this ${itemNoun([banner], 1)}`} variant="error" />);
      return;
    }
    setBannersToDelete([]);
    setBannerToDelete(banner);
    setDeleteModalOpen(true);
  };

  const handleBulkDeleteClick = (bulkBanners: Banner[]) => {
    const allowed = bulkBanners.filter(b => canDeleteBanner(b, userId ?? undefined, isAdmin));
    if (allowed.length === 0) return;
    setBannerToDelete(null);
    setBannersToDelete(allowed);
    setDeleteModalOpen(true);
  };

  const handleDeleteConfirm = async () => {
    const isBulk = bannersToDelete.length > 0;
    const targets = isBulk ? bannersToDelete : bannerToDelete ? [bannerToDelete] : [];
    if (targets.length === 0) return;

    try {
      setIsDeleting(true);
      const results = await Promise.allSettled(
        targets.map(b => BannerService.deleteBanner(b.id)),
      );

      const succeeded = results.filter(r => r.status === 'fulfilled').length;
      const failed = results.length - succeeded;
      const deletedIds = new Set(
        targets.filter((_, i) => results[i].status === 'fulfilled').map(b => b.id),
      );

      const updatedBanners = banners.filter(b => !deletedIds.has(b.id));
      setBanners(updatedBanners);

      if (isBulk) {
        const msg = failed > 0
          ? `Moved ${succeeded} of ${targets.length} ${itemNoun(targets)} to Trash. ${failed} failed.`
          : `${succeeded} ${itemNoun(targets, succeeded)} moved to Trash.`;
        toast.custom((id) => <TiketSnackbar id={id} message={msg} variant={failed > 0 ? 'error' : 'default'} />);
        setSelectedBannerIds(new Set());
        setSelectedBannerId(null);
      } else {
        toast.custom((id) => (
          <TiketSnackbar id={id} message={failed > 0 ? `Failed to delete ${itemNoun(targets, 1)}` : `${itemNoun(targets, 1) === 'project' ? 'Project' : 'Banner'} moved to Trash. It's deleted for good after 30 days.`} variant={failed > 0 ? 'error' : 'default'} />
        ));
        if (selectedBannerId && deletedIds.has(selectedBannerId)) {
          setSelectedBannerId(null);
        }
      }

      setDeleteModalOpen(false);
      setBannerToDelete(null);
      setBannersToDelete([]);
      onDataChange?.();

      if (activeCategory === 'Drafts') {
        const remainingDrafts = updatedBanners.filter(b => b.status === 'draft' && b.createdBy === session?.user.id);
        if (remainingDrafts.length === 0) {
          navigate('/banners/promo-banner');
        }
      }
    } catch (error) {
      console.error('Failed to delete banner(s):', error);
      toast.custom((id) => (
        <TiketSnackbar id={id} message="Failed to delete banner" variant="error" />
      ));
    } finally {
      setIsDeleting(false);
    }
  };

  const createBannerDuplicate = async (banner: Banner): Promise<string | null> => {
    if (!banner.form_data) return null;

    const newBannerId = crypto.randomUUID();
    const newName = `${banner.name}_copy`;

    const payload = {
      id: newBannerId,
      name: newName,
      category: banner.category,
      status: 'draft',
      form_data: {
        ...banner.form_data,
        bannerName: newName,
        last_step: 1,
      },
      created_by: session!.user.id,
      image_url_en: banner.imageUrl,
      image_url_id: banner.imageUrl,
      product: banner.product,
      metadata: {
        dimension: banner.dimension,
        fileSize: banner.fileSize,
      },
    };

    // @ts-ignore
    await BannerService.saveBanner(payload);
    return newBannerId;
  };

  // Rename from the context menu — updates the stored name (and form_data.bannerName) without opening the editor.
  // The fixed "<Vertical> - " / "To Do - " prefix stays locked; only the part after it is editable.
  const [renameTarget, setRenameTarget] = useState<{ banner: Banner; prefix: string; suffix: string; error?: string } | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  const openRename = (banner: Banner) => {
    const name = banner.name || '';
    const m = name.match(RENAME_PREFIX_RE);
    setRenameTarget({ banner, prefix: m ? m[0] : '', suffix: m ? name.slice(m[0].length) : name });
  };
  const handleRename = async () => {
    if (!renameTarget) return;
    const { banner, prefix } = renameTarget;
    const suffix = renameTarget.suffix.trim();
    if (!suffix) return;
    const name = `${prefix}${suffix}`;
    if (name === banner.name) { setRenameTarget(null); return; }
    setIsRenaming(true);
    try {
      // Same uniqueness rules as the editors: DLP / TTD projects within their own category, everything else across all banners.
      const category = getBannerCategory(banner);
      const perCategory = category === 'DLP Assets' || category === 'TTD Promo Asset';
      const taken = perCategory
        ? await BannerService.isNameTaken(category, name, banner.id)
        : (await BannerService.listBanners()).some((b) => b.id !== banner.id && (b.name || '').trim().toLowerCase() === name.toLowerCase());
      if (taken) {
        setRenameTarget((t) => (t ? { ...t, error: perCategory ? `Name already exists in ${category}. Please choose another.` : 'Banner name already exists. Please choose another.' } : t));
        return;
      }
      await BannerService.patchBanner(banner.id, {
        name,
        ...(banner.form_data ? { form_data: { ...banner.form_data, bannerName: name } } : {}),
        ...(session?.user ? { last_edited_by_id: session.user.id, last_edited_by_name: getUserDisplayName(session.user, 'Unknown') } : {}),
      });
      setRenameTarget(null);
      await loadBanners();
      onDataChange?.();
      toast.custom((id) => <TiketSnackbar id={id} message={`Renamed to "${name}"`} />);
    } catch (error) {
      console.error('Rename failed:', error);
      toast.custom((id) => <TiketSnackbar id={id} message="Failed to rename" variant="error" />);
    } finally {
      setIsRenaming(false);
    }
  };

  const handleDuplicate = async (banner: Banner): Promise<void> => {
    try {
      const newBannerId = await createBannerDuplicate(banner);
      if (!newBannerId) {
        toast.custom((id) => (
          <TiketSnackbar
            id={id}
            message="Cannot duplicate this banner (missing form data)"
            variant="error"
          />
        ));
        return;
      }

      await loadBanners();
      onDataChange?.();

      toast.custom((id) => (
        <TiketSnackbar
          id={id}
          message="Banner duplicated to Drafts"
        />
      ), { duration: 4000 });

      navigate(`/banners/drafts?highlight=${newBannerId}`);
    } catch (error) {
      console.error("Duplicate failed", error);
      toast.custom((id) => (
        <TiketSnackbar
          id={id}
          message="Failed to duplicate banner"
          variant="error"
        />
      ));
      throw error; // Propagate error so button can reset state
    }
  };

  // DLP Assets / TTD Promo Asset are sets of banners: ask whether to get one ZIP or a single banner (EN / ID)
  const [downloadChoice, setDownloadChoice] = useState<{ banner: Banner; scaleFactor: number; listing?: boolean } | null>(null);
  const runSetZip = async (banner: Banner, scaleFactor: number) => {
    const renderer = offscreenRendererRef.current;
    if (!renderer) {
      toast.custom((id) => <TiketSnackbar id={id} message="Download system not ready. Please try again." variant="error" />);
      return;
    }
    const fd = banner.form_data as any;
    if (getBannerCategory(banner) === 'DLP Assets' && fd?.dlp) {
      await renderer.downloadDlpZip({
        projectName: banner.name || 'DLP Assets',
        zipName: dlpZipBaseName(fd.verticalCategory === 'Hotel' ? 'Accom' : fd.verticalCategory, banner.name || ''),
        scaleFactor,
        banners: buildDlpZipManifest(fd.dlp),
      });
    } else if (fd?.ttd) {
      await renderer.downloadDlpZip(buildTtdZipParams(fd.ttd, banner.name || 'TTD Promo Asset', scaleFactor));
    }
  };
  // Individual: one banner of the set, one language per click (same renderer path as a normal banner download)
  const runSetBanner = async (name: string, formData: any, scaleFactor: number, lang: 'en' | 'id') => {
    if (!offscreenRendererRef.current) {
      toast.custom((id) => <TiketSnackbar id={id} message="Download system not ready. Please try again." variant="error" />);
      return;
    }
    await offscreenRendererRef.current.downloadBanner({ name, form_data: formData } as any, scaleFactor, lang);
  };

  const handleDownload = async (banner: Banner, scaleFactor: number = 1) => {
      if (!canExportBanner(banner)) {
        toast.custom((id) => <TiketSnackbar id={id} message="Waiting for illustrator approval" variant="error" />);
        return;
      }
      const cat = getBannerCategory(banner);
      if ((cat === 'DLP Assets' && banner.form_data?.dlp) || (cat === 'TTD Promo Asset' && banner.form_data?.ttd)) {
        setDownloadChoice({ banner, scaleFactor });
        return;
      }
      // Use offscreen vector rendering for true high-quality downloads (same method as InspectorPanel)
      if (offscreenRendererRef.current) {
          await offscreenRendererRef.current.downloadBanner(banner, scaleFactor);
      } else {
          console.error('OffscreenBannerRenderer not available');
          toast.custom((id) => (
            <TiketSnackbar id={id} message="Download system not ready. Please try again." variant="error" />
          ));
      }
  };

  const handleResize = async (banner: Banner) => {
    if (!offscreenRendererRef.current) {
      toast.custom((id) => <TiketSnackbar id={id} message="Resize preview is not ready. Please try again." variant="error" />);
      return;
    }

    const toastId = toast.custom((id) => (
      <TiketSnackbar id={id} message="Preparing the source banner..." variant="default" />
    ), { duration: Infinity });

    try {
      // Rebuild the banner from form_data and its key visual rather than passing
      // image_url_en, which may be an outdated export with the wrong background.
      const sourceBlob = await offscreenRendererRef.current.captureBannerForResize(banner);
      const handoffKey = crypto.randomUUID();
      await handoffStore.set(handoffKey, sourceBlob);
      window.location.href = `/tools/generative-resize?handoffKey=${handoffKey}&source=dashboard`;
    } catch (error) {
      console.error('Failed to prepare banner for resize', error);
      toast.dismiss(toastId);
      toast.custom((id) => (
        <TiketSnackbar id={id} message="Could not prepare this banner for resize. Please try again." variant="error" />
      ));
    }
  };

  const handlePublishToggle = (banner: Banner) => {
      // Optimistic update
      const newStatus = banner.status === 'published' ? 'draft' : 'published';
      setBanners(banners.map(b => 
        b.id === banner.id 
          ? { ...b, status: newStatus as any, isPublished: newStatus === 'published' }
          : b
      ));
      toast.custom((id) => <TiketSnackbar id={id} message={`Banner "${banner.name}" is now ${newStatus}`} />);
      onDataChange?.(); // Update counts
  };

  const handleRestore = async (banner: Banner, historyItem: any, newImageUrl?: string) => {
      if (!session?.user) return;
      
      try {
          const userName = getUserDisplayName(session.user, 'Unknown');
          const userAvatar = getUserAvatarUrl(session.user);
          
          const payload = {
              ...historyItem,
              last_edited_by_id: session.user.id,
              last_edited_by_name: userName,
              user_avatar: userAvatar,
              updated_at: new Date().toISOString(),
              restore_note: `Restored from Version ${historyItem.version}`
          };

          if (newImageUrl) {
              payload.image_url_en = newImageUrl;
              // Ensure legacy fields are also updated if they exist in the history item
              if (payload.imageUrl) payload.imageUrl = newImageUrl;
          }
          
          // The backend automatically snapshots the *current* master (e.g. v2) before saving this payload as new version (e.g. v3).
          // The new version will contain the content of 'historyItem' (v1).
          const updated = await BannerService.updateBanner(banner.id, payload);
          
          toast.custom((id) => <TiketSnackbar id={id} message={`Version ${historyItem.version} has been restored as Version ${updated.version || 'new'}`} />);
          
          loadBanners(); 
          onDataChange?.(); 
      } catch (e) {
          console.error("Restore failed", e);
          toast.custom((id) => <TiketSnackbar id={id} message="Failed to restore banner" variant="error" />);
      }
  };

  const handleSelectBanner = (bannerId: string, shiftKey: boolean) => {
    window.getSelection()?.removeAllRanges();

    if (shiftKey) {
      setSelectedBannerIds(prev => {
        const next = new Set(prev);
        if (next.size === 0 && selectedBannerId && selectedBannerId !== bannerId) {
          next.add(selectedBannerId);
        }
        if (next.has(bannerId)) next.delete(bannerId);
        else next.add(bannerId);

        const nextIds = Array.from(next);
        if (nextIds.length === 0) {
          setSelectedBannerId(null);
        } else if (next.has(bannerId)) {
          setSelectedBannerId(bannerId);
        } else {
          setSelectedBannerId(nextIds[nextIds.length - 1]);
        }

        return next;
      });
    } else if (selectedBannerId === bannerId && selectedBannerIds.size === 0) {
      // Clicking the selected card again unselects it
      setSelectedBannerId(null);
    } else {
      setSelectedBannerIds(new Set());
      setSelectedBannerId(bannerId);
    }
  };

  const clearMultiSelect = () => {
    setSelectedBannerIds(new Set());
    setSelectedBannerId(null);
  };

  // Esc unselects (unless a dialog is open, where Esc closes the dialog)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      setSelectedBannerIds(new Set());
      setSelectedBannerId(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const handleBulkDuplicate = async (bulkBanners: Banner[]) => {
    const duplicatable = bulkBanners.filter(b => b.form_data);
    if (duplicatable.length === 0) {
      toast.custom((id) => <TiketSnackbar id={id} message={`None of the selected ${itemNoun(bulkBanners)} can be duplicated`} variant="error" />);
      return;
    }
    const createdIds: string[] = [];
    for (const banner of duplicatable) {
      try {
        const newId = await createBannerDuplicate(banner);
        if (newId) createdIds.push(newId);
      } catch (error) {
        console.error('Bulk duplicate item failed', error);
      }
    }
    if (createdIds.length > 0) {
      await loadBanners();
      onDataChange?.();
      clearMultiSelect();
      toast.custom((id) => <TiketSnackbar id={id} message={`${createdIds.length} ${itemNoun(duplicatable, createdIds.length)} duplicated to Drafts`} />);
      navigate(`/banners/drafts?highlight=${createdIds[createdIds.length - 1]}`);
    } else {
      toast.custom((id) => <TiketSnackbar id={id} message={`Failed to duplicate ${itemNoun(duplicatable)}`} variant="error" />);
    }
  };

  // Bulk download exports at 1.5x; desktop ratios stay capped at 1600px wide (DESKTOP_MAX_EXPORT_WIDTH).
  const BULK_EXPORT_SCALE = 1.5;
  const handleBulkDownload = async (bulkBanners: Banner[]) => {
    const withImages = bulkBanners.filter(b => b.form_data || b.imageUrl);
    const downloadable = withImages.filter(canExportBanner);
    const skipped = withImages.length - downloadable.length;
    if (skipped > 0) {
      toast.custom((id) => <TiketSnackbar id={id} message={`${skipped} ${itemNoun(withImages, skipped)} skipped: waiting for illustrator approval`} />);
    }
    if (downloadable.length === 0) {
      toast.custom((id) => <TiketSnackbar id={id} message={`None of the selected ${itemNoun(bulkBanners)} have images`} variant="error" />);
      return;
    }
    toast.custom((id) => <TiketSnackbar id={id} message={`Downloading ${downloadable.length} ${itemNoun(downloadable)} (1.5x)...`} />);
    for (const banner of downloadable) {
      const dlp = banner.form_data?.dlp;
      // DLP Assets is a set of sub-banners: download it as one ZIP (same as its own "Download as ZIP"),
      // not a single PNG of just the thumbnail — every other category downloads as one banner.
      if (getBannerCategory(banner) === 'DLP Assets' && dlp) {
        if (offscreenRendererRef.current) {
          await offscreenRendererRef.current.downloadDlpZip({
            projectName: banner.name || 'DLP Assets',
            zipName: dlpZipBaseName((banner.form_data as any)?.verticalCategory === 'Hotel' ? 'Accom' : (banner.form_data as any)?.verticalCategory, banner.name || ''),
            scaleFactor: BULK_EXPORT_SCALE,
            banners: buildDlpZipManifest(dlp),
          });
        }
      } else if (getBannerCategory(banner) === 'TTD Promo Asset' && banner.form_data?.ttd) {
        await offscreenRendererRef.current?.downloadDlpZip(buildTtdZipParams(banner.form_data.ttd, banner.name || 'TTD Promo Asset', BULK_EXPORT_SCALE));
      } else {
        await handleDownload(banner, BULK_EXPORT_SCALE);
      }
      // Give the offscreen portal and browser download stack time to settle
      // before mounting the next banner capture.
      await new Promise(r => setTimeout(r, 1200));
    }
  };

  const handleBulkMoveToDrafts = async (bulkBanners: Banner[]) => {
    const published = bulkBanners.filter(b => b.status === 'published');
    if (published.length === 0) return;
    try {
      await Promise.allSettled(
        published.map(b => BannerService.patchBanner(b.id, { status: 'draft' })),
      );
      toast.custom((id) => <TiketSnackbar id={id} message={`${published.length} banner(s) moved to Drafts`} />);
      clearMultiSelect();
      await loadBanners();
      onDataChange?.();
    } catch (error) {
      console.error('Bulk move to drafts failed:', error);
      toast.custom((id) => <TiketSnackbar id={id} message="Failed to move banners" variant="error" />);
    }
  };

  const handleBulkPublish = async (bulkBanners: Banner[]) => {
    const allDrafts = bulkBanners.filter(b => b.status === 'draft' || b.status === 'approved');
    const drafts = allDrafts.filter(b => canPublish(b, approvalActor, approvalSettings));
    if (allDrafts.length > drafts.length) {
      toast.custom((id) => <TiketSnackbar id={id} message={`${allDrafts.length - drafts.length} item(s) skipped: they need illustrator approval first`} />);
    }
    if (drafts.length === 0) return;
    try {
      await Promise.allSettled(
        drafts.map(b => BannerService.patchBanner(b.id, { status: 'published' })),
      );
      toast.custom((id) => <TiketSnackbar id={id} message={`${drafts.length} draft(s) published`} />);
      clearMultiSelect();
      await loadBanners();
      onDataChange?.();
    } catch (error) {
      console.error('Bulk publish failed:', error);
      toast.custom((id) => <TiketSnackbar id={id} message="Failed to publish banners" variant="error" />);
    }
  };

  const isMultiSelect = selectedBannerIds.size >= 2;
  const selectedBanners = useMemo(
    () => banners.filter(b => selectedBannerIds.has(b.id)),
    [banners, selectedBannerIds],
  );

  const selectedBanner = banners.find(b => b.id === selectedBannerId) || null;

  // Approval page tabs: To review (illustrators only) / Submitted / Approved, counts across all categories
  const approvalTabItems = isApprovalPage
    ? visibleApprovalTabs.map(t => ({ id: t.id, label: `${t.label} (${approvalCounts[t.id]})` }))
    : [];

  // Category dropdown (Drafts / Approval), default "All Category".
  // Approval: only the categories with illustrator approval (TTD Promo Asset for now). Drafts: categories I have drafts in.
  const categoryOptions = useMemo(() => {
    if (!isWorkPage) return [];
    const cats: string[] = isApprovalPage
      ? [...APPROVAL_CATEGORIES]
      : DRAFT_TAB_CATEGORIES.filter(cat => banners.some(b => isInProgress(b) && getBannerCategory(b) === cat));
    return cats;
  }, [banners, isWorkPage, isApprovalPage, myId]);

  // If the selected category is no longer offered, fall back to All
  useEffect(() => {
    if (categoryFilter.some(c => !categoryOptions.includes(c))) setCategoryFilter(categoryFilter.filter(c => categoryOptions.includes(c)));
  }, [categoryOptions, categoryFilter]);

  // Track presence for all visible banners
  const bannerIds = useMemo(() => filteredBanners.map(b => b.id), [filteredBanners]);
  const presenceMap = useAllBannersPresence(bannerIds);

  return (
    <>
        <OffscreenBannerRenderer ref={offscreenRendererRef} />
        <MainContent
          banners={filteredBanners}
          viewMode={viewMode}
          onViewModeChange={onViewModeChange}
          verticalFilter={verticalFilter}
          onVerticalFilterChange={onVerticalFilterChange}
          ratioFilter={ratioFilter}
          onRatioFilterChange={onRatioFilterChange}
          sortBy={sortBy}
          onSortChange={onSortChange}
          selectedBannerId={selectedBannerId}
          selectedBannerIds={selectedBannerIds}
          onSelectBanner={handleSelectBanner}
          isSidebarCollapsed={isSidebarCollapsed}
          isLoading={isLoading}
          searchQuery={searchQuery}
          highlightId={highlightId}
          onHighlightHandled={handleHighlightHandled}
          presenceMap={presenceMap}
          availableRatios={availableRatios}
          availableVerticals={availableVerticals}
          {...(isTtdPage ? { templateFilter, onTemplateFilterChange: setTemplateFilter, templateOptions: TTD_TEMPLATE_OPTIONS } : {})}
          onEditBanner={(banner) => handleEdit(banner)}
          onRenameBanner={openRename}
          onResizeBanner={handleResize}
          onDuplicateBanner={handleDuplicate}
          onDownloadBanner={handleDownload}
          onDeleteBanner={handleDeleteClick}
          onBulkDelete={handleBulkDeleteClick}
          onBulkDuplicate={handleBulkDuplicate}
          onBulkDownload={handleBulkDownload}
          onBulkMoveToDrafts={handleBulkMoveToDrafts}
          onBulkPublish={handleBulkPublish}
          onClearSelection={clearMultiSelect}
          showCategoryBadge={isWorkPage}
          {...(isWorkPage ? { categoryFilter, onCategoryFilterChange: (f: string[]) => { setCategoryFilter(f); clearMultiSelect(); }, categoryOptions } : {})}
          headerSlot={approvalTabItems.length > 1 ? (
            // Only one tab that applies to me (e.g. an illustrator who never submits): no tab row at all
            <TiketTabs
              items={approvalTabItems}
              activeId={approvalTab}
              onChange={(id) => { setApprovalTab(id); clearMultiSelect(); }}
            />
          ) : undefined}
        />
        <AlertDialog open={!!downloadChoice} onOpenChange={(o) => { if (!o) setDownloadChoice(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Download {downloadChoice?.banner.name}</AlertDialogTitle>
              <AlertDialogDescription>
                {downloadChoice?.listing
                  ? 'Pick a banner and language (one file per click).'
                  : 'This project has several banners (EN & ID each). Download everything as one ZIP, or pick a single banner?'}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {downloadChoice?.listing && (
              <div className="flex flex-col gap-2">
                {listSetBanners(downloadChoice.banner.form_data as any, downloadChoice.banner.name || 'Banner').map((item) => (
                  <div key={item.label} className="flex items-center justify-between gap-2 px-3 py-2 bg-[#f2f4f8] rounded-[8px]">
                    <span className="text-sm font-semibold text-[#303135]">{item.label}</span>
                    <div className="flex gap-1">
                      {(['en', 'id'] as const).map((lang) => (
                        <button
                          key={lang}
                          type="button"
                          className="min-w-[48px] px-2 py-1 text-[12px] font-bold text-[#007BFF] bg-white rounded-[6px] border border-[#d8dce8] hover:bg-[#f2f8ff] transition-colors"
                          onClick={() => { const c = downloadChoice; setDownloadChoice(null); void runSetBanner(item.name, item.formData, c.scaleFactor, lang); }}
                        >
                          {lang.toUpperCase()}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              {!downloadChoice?.listing && (
                <>
                  <AlertDialogAction
                    className="bg-white text-[#007BFF] border border-[#007BFF] hover:bg-[#f2f8ff]"
                    onClick={(e) => { e.preventDefault(); setDownloadChoice((c) => (c ? { ...c, listing: true } : c)); }}
                  >
                    Individual banner
                  </AlertDialogAction>
                  <AlertDialogAction
                    onClick={() => { const c = downloadChoice; setDownloadChoice(null); if (c) void runSetZip(c.banner, c.scaleFactor); }}
                  >
                    ZIP
                  </AlertDialogAction>
                </>
              )}
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <AlertDialog open={!!renameTarget} onOpenChange={(o) => { if (!o && !isRenaming) setRenameTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Rename</AlertDialogTitle>
            </AlertDialogHeader>
            <div className="flex flex-col gap-[6px]">
              <div className={`flex items-center w-full h-[44px] rounded-[8px] border bg-white ${renameTarget?.error ? 'border-[#d4183d]' : 'border-[#d8dce8] focus-within:border-[#007BFF]'}`}>
                {renameTarget?.prefix && <span className="pl-[12px] text-[14px] font-medium text-[#71747d] whitespace-nowrap select-none">{renameTarget.prefix}</span>}
                <input
                  autoFocus
                  value={renameTarget?.suffix ?? ''}
                  onChange={(e) => setRenameTarget((t) => (t ? { ...t, suffix: e.target.value, error: undefined } : t))}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void handleRename(); } }}
                  onFocus={(e) => e.currentTarget.select()}
                  className={`flex-1 min-w-0 h-full pr-[12px] ${renameTarget?.prefix ? 'pl-[4px]' : 'pl-[12px]'} bg-transparent outline-none text-[14px] font-medium text-[#303135]`}
                />
              </div>
              {renameTarget?.error && <span className="text-[12px] text-[#d4183d]">{renameTarget.error}</span>}
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={isRenaming}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                disabled={isRenaming || !renameTarget?.suffix.trim() || !!renameTarget?.error}
                onClick={(e) => { e.preventDefault(); void handleRename(); }}
              >
                {isRenaming ? 'Saving...' : 'Rename'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <AlertDialog open={!!migrateTarget} onOpenChange={(o) => { if (!o) setMigrateTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>This banner uses the old settings</AlertDialogTitle>
              <AlertDialogDescription>
                The banner builder has new layouts and defaults. To edit this banner, a copy is created as a new draft on the latest settings.
                The original stays exactly as it is and can't be edited.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={() => { const b = migrateTarget?.banner; setMigrateTarget(null); if (b) void migrateAndEdit(b); }}>Duplicate & edit</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <InspectorPanel
          selectedBanner={isMultiSelect ? null : selectedBanner}
          selectedBanners={isMultiSelect ? selectedBanners : undefined}
          preloadedPreviewUrls={preloadedPreviewUrls}
          onEdit={handleEdit}
          onDownload={handleDownload}
          onDelete={handleDeleteClick}
          onPublishToggle={handlePublishToggle}
          onDuplicate={handleDuplicate}
          onRestore={handleRestore}
          onBulkDelete={handleBulkDeleteClick}
          onBulkDuplicate={handleBulkDuplicate}
          onBulkDownload={handleBulkDownload}
          onBulkMoveToDrafts={handleBulkMoveToDrafts}
          onBulkPublish={handleBulkPublish}
          onClearSelection={clearMultiSelect}
          onApprovalChanged={() => { void loadBanners(); onDataChange?.(); }}
          session={session}
          renderer={offscreenRendererRef}
        />
        <DeleteModal
            isOpen={deleteModalOpen}
            banner={bannerToDelete}
            banners={bannersToDelete}
            onConfirm={handleDeleteConfirm}
            onCancel={() => { setDeleteModalOpen(false); setBannerToDelete(null); setBannersToDelete([]); }}
            isLoading={isDeleting}
        />
    </>
  );
}