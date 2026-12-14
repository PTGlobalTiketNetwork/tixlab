import { useStickyBar, STICKY_SHADOW } from '@/hooks/useStickyBar';
import { useAutoSaveDraft, AutoSaveIndicator } from '@/hooks/useAutoSaveDraft';
import { useUserTouched } from '@/hooks/useUserTouched';
import { useOriginalBanner } from '@/hooks/useOriginalBanner';
import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { AlertTriangle, Lock, Unlock, RotateCcw } from 'lucide-react';
import { BANNER_SPECS } from '../../../config/banner-layouts';
import { BannerFormData, ContentTranslation } from './types';
import { migratePolaroidLayout, POLAROID_LAYOUT_VERSION } from './components/PolaroidCollage';
import { FormStepConfig } from './FormStepConfig';
import { FormStep2 } from './FormStep2';
import { FormStep3 } from './FormStep3';
import { LivePreview } from './LivePreview';
import { SuccessScreen } from './SuccessScreen';
import { BannerService } from '../../../services/bannerService';
import { SETTINGS_VERSION } from './settingsVersion';
import { NEW_LANDSCAPE_21_CONTENT_SCALE } from './utils/layoutUtils';
import { toast } from 'sonner';
import { TiketSnackbar } from '../ui/TiketSnackbar';
import { Header } from '../Header';
import { FontStyles } from './FontStyles';
import svgPaths from '../../../imports/svg-dropdown-chevron';
import { supabase } from '../../../utils/supabase/client';
import { TiketBreadcrumb, TiketStepper, TiketButton } from '../ui/tiket-ui';
import type { TiketStepItem } from '../ui/tiket-ui';
import { usePresence } from '../../../hooks/usePresence';
import { ComparisonModal } from './components/ComparisonModal';
import { Info } from 'lucide-react';
import { useNavigationBlocker } from '../../../context/NavigationBlockerContext';
import { NavigationBlockerDialog } from '../NavigationBlockerDialog';
import { Edit3, Save, Trash2 } from 'lucide-react';
import { getUserAvatarUrl } from '../../utils/userDisplay';
import { startCreationTimer, stopCreationTimer } from '../../../utils/creationTimer';

interface CreateBannerProps {
  onBack: (message?: string, destination?: 'drafts' | 'category') => void;
  userName: string;
  userId?: string;
  userAvatar?: string;
  initialData?: BannerFormData;
  editingId?: string;
  initialStatus?: 'draft' | 'published';
  initialCategory?: string;
  initialSeconds?: number; // active time already spent on this banner (editing)
}

export const initialFormDataBase: BannerFormData = {
  polaroidLayoutVersion: POLAROID_LAYOUT_VERSION, // new forms already use the current frame order
  // Step 1: Configuration
  bannerName: '',
  landscapeContentScale: NEW_LANDSCAPE_21_CONTENT_SCALE, // only read by the 2:1/3:1 layout
  bannerCategory: 'Promo Banner',
  
  // Promo Banner Specific
  verticalCategory: '',
  bannerStyle: 'Style 1 (Regular promo campaign)',
  bannerRatio: 'Landscape (2:1)',

  // Legacy Step 1 Fields
  promoType: 'Daily Promo',
  background: 'NHA',
  headlineType: '1 Headline',
  discountAmountType: '1 Number',
  
  // Step 2: Content Nudge
  content: {
    en: {
      headline: '',
      subHeadline: '',
      secondHeadline: '',
      mainBenefit: '',
      mainBenefitUnit: '',
      mainBenefitType: '3D Color',
      secondaryBenefit: '',
      additionalBadge: false,
      additionalBadgeText: '',
      
      nudgeType: 'Start from',
      prefixType: 'start_from',
      mainBenefitPrefix: 'Start from',
      discountType: 'IDR',
      discountAmount: '',
      unit: 'K',
      unitDisplayType: 'icon',
      unitIconColor: '#FEE645',
      labelDiscount: false,
      labelDiscountType: 'With icon',
      labelDiscountText: '',
      additionalLabel: false,
      additionalLabelType: 'Preset',
      additionalLabelText: 'Limited Offer',
      termsAndCondition: true,
      termsText: '',
      headlineFontSize: 24,
    },
    id: {
      headline: '',
      subHeadline: '',
      secondHeadline: '',
      mainBenefit: '',
      mainBenefitUnit: '',
      mainBenefitType: '3D Color',
      secondaryBenefit: '',
      additionalBadge: false,
      additionalBadgeText: '',

      nudgeType: 'Start from',
      prefixType: 'start_from',
      mainBenefitPrefix: 'Mulai dari',
      discountType: 'IDR',
      discountAmount: '',
      unit: 'Rb',
      unitDisplayType: 'icon',
      unitIconColor: '#FEE645',
      labelDiscount: false,
      labelDiscountType: 'With icon',
      labelDiscountText: '',
      additionalLabel: false,
      additionalLabelType: 'Preset',
      additionalLabelText: 'Limited Offer',
      termsAndCondition: true,
      termsText: '',
      headlineFontSize: 24,
    },
  },
  showStamp: false,
  showCampaignLogo: false,
  partnerLogos: [],
  showPartnerLogo: false,
  showJhtLogo: false,
  backgroundType: 'image',
  keyVisualScale: 100,
  keyVisualPosition: { x: 50, y: 50 },
};

export function CreateBanner({ 
  onBack, 
  userName, 
  userAvatar,
  initialData,
  editingId,
  initialStatus,
  initialCategory,
  initialSeconds = 0,
  embedded = false,
  fullWidth = false,
  userId,
}: CreateBannerProps & { embedded?: boolean; fullWidth?: boolean; userId?: string; userAvatar?: string }) {
  const { category: categorySlug } = useParams<{ category: string }>();
  const navigate = useNavigate();

  // Presence Logic
  const presenceUsers = usePresence(editingId, userId ? { id: userId, name: userName, avatar: userAvatar } : null);

  // Conflict Detection Logic
  useEffect(() => {
    if (!editingId || !userId) return;

    const channel = supabase.channel('banner_updates')
        .on(
            'broadcast',
            { event: 'NEW_VERSION_SAVED' },
            (payload) => {
                const { bannerId, userId: remoteUserId, userName: remoteUserName } = payload.payload;
                // Check if update is for this banner and NOT from current user
                if (bannerId === editingId && remoteUserId !== userId) {
                     setRemoteVersion({
                         userId: remoteUserId,
                         userName: remoteUserName || 'Unknown',
                         bannerId
                     });
                     // Optional: Show toast as well
                     // Use Custom Snackbar
                     toast.custom((t) => (
                        <TiketSnackbar 
                            id={t} 
                            message={`${remoteUserName || 'Someone'} has saved a new version.`} 
                            cta={{
                                label: 'View Changes',
                                onClick: () => setIsComparisonModalOpen(true)
                            }}
                        />
                     ));
                }
            }
        )
        .subscribe();

    return () => {
        supabase.removeChannel(channel);
    };
  }, [editingId, userId]);

  // Display-only override — internal bannerCategory value stays unchanged.
  const categoryDisplayLabels: Record<string, string> = {
    'Hero Landing Page Header': 'Hero LP Header',
  };

  // Map URL slug to Category Name
  const categoryMap: Record<string, string> = {
    'promo-banner': 'Promo Banner',
    'homepage-promo-banner': 'Homepage Promo Banner',
    'hero-landing-page-header': 'Hero Landing Page Header',
    'product-entry-point': 'Product Entry Point',
    'dlp-assets': 'DLP Assets',
    'ttd-promo-asset': 'TTD Promo Asset',
  };

  // Determine Category: 
  // 1. Initial Data (Edit Mode)
  // 2. Initial Category Prop (Legacy)
  // 3. URL Param (Create Mode)
  const determinedCategory = useMemo(() => {
      if (initialData?.bannerCategory) return initialData.bannerCategory;
      if (initialCategory) return initialCategory;
      if (categorySlug && categoryMap[categorySlug]) return categoryMap[categorySlug];
      return 'Promo Banner'; // Default
  }, [initialData, initialCategory, categorySlug]);

  const [currentStep, setCurrentStep] = useState(() => {
      if (initialStatus === 'published') return 1;
      const savedStep = initialData?.last_step;
      const parsedStep = typeof savedStep === 'string' ? parseInt(savedStep, 10) : savedStep;
      
      if (parsedStep && !isNaN(parsedStep) && parsedStep > 0 && parsedStep <= 3) {
          return parsedStep;
      }
      return 1;
  });
  const [maxStepReached, setMaxStepReached] = useState(() => {
      if (initialStatus === 'published') return 3;
      const savedStep = initialData?.last_step;
      const parsedStep = typeof savedStep === 'string' ? parseInt(savedStep, 10) : savedStep;
      
      if (parsedStep && !isNaN(parsedStep) && parsedStep > 0 && parsedStep <= 3) {
          return parsedStep;
      }
      return 1;
  });
  const [formData, setFormData] = useState<BannerFormData>(() => {
      if (initialData) return migratePolaroidLayout(initialData);
      
      // Customize defaults based on Category
      const base = JSON.parse(JSON.stringify(initialFormDataBase)); // Deep clone to avoid mutation
      base.settingsVersion = SETTINGS_VERSION;
      if (determinedCategory === 'Product Entry Point') {
          base.content.en.headlineFontSize = 14;
          base.content.id.headlineFontSize = 14;
          base.backgroundColor = '#007BFF'; // Default B400
          base.keyVisualPosition = { x: 0, y: 0 };
          base.keyVisualScale = 100;
          
          // Clear defaults for Progressive Disclosure
          base.platform = undefined;
          base.bannerRatio = undefined; 
          base.entryPointVariant = undefined;
      }

      return {
          ...base,
          bannerCategory: determinedCategory as any
      };
  });
  // Active-time tracker: counts while the create flow is open and the user is active (saved as metadata.creation_seconds)
  useEffect(() => {
    startCreationTimer(initialSeconds);
    return () => stopCreationTimer();
  }, []);
  const [isDone, setIsDone] = useState(false);
  const [errors, setErrors] = useState<{ bannerName?: string }>({});
  const [isSavingDraft, setIsSavingDraft] = useState(false);
  const [isFinishModalOpen, setIsFinishModalOpen] = useState(false);
  // Exit Confirmation State
  const [isExitModalOpen, setIsExitModalOpen] = useState(false);
  // Validation State
  const [nameValidation, setNameValidation] = useState<{
    status: 'idle' | 'checking' | 'valid' | 'invalid';
    message?: string;
  }>({ status: 'idle' });

  // Overwrite Mode State
  const [isOverwriteModalOpen, setIsOverwriteModalOpen] = useState(false);
  const [isOverwriteMode, setIsOverwriteMode] = useState(false);
  const [logoutPending, setLogoutPending] = useState(false);

  // Conflict Detection State
  const [remoteVersion, setRemoteVersion] = useState<{
    userId: string;
    userName: string;
    bannerId: string;
  } | null>(null);
  const [isComparisonModalOpen, setIsComparisonModalOpen] = useState(false);


  // Preview Controls State
  const [previewControls, setPreviewControls] = useState<{
    isUnlocked: boolean;
    isSquare: boolean;
    onToggleLock: () => void;
    onResetPositions: () => void;
  } | null>(null);

  // Translation State
  const [isTranslating, setIsTranslating] = useState(false);

  // Active Language Tab State (Lifted from FormStep2)
  const [activeTab, setActiveTab] = useState<'en' | 'id'>('en');
  // The compact name + steps bar under the header only shows once the page is scrolled
  const [scrolled, setScrolled] = useState(false);
  const stepBarRef = useRef<HTMLDivElement>(null);
  const { shadow: stepBarShadow } = useStickyBar(stepBarRef, scrolled);
  useEffect(() => {
    const onScroll = (e: Event) => {
      const target = e.target as HTMLElement | Document | null;
      const y = Math.max(window.scrollY, (target && (target as HTMLElement).scrollTop) || 0);
      setScrolled(y > 80);
    };
    window.addEventListener('scroll', onScroll, true); // capture: works whichever element scrolls
    return () => window.removeEventListener('scroll', onScroll, true);
  }, []);
  // 2:1 + desktop version. The form tabs (left) and the preview tabs (right) are independent:
  // switching the form to Desktop does not change what the preview shows, and the preview starts on 'all'.
  const [deviceTab, setDeviceTab] = useState<'mobile' | 'desktop'>('mobile'); // form
  const [previewTab, setPreviewTab] = useState<'mobile' | 'desktop' | 'all'>('all'); // preview

  // Navigation Blocker State
  const [showNavigationBlocker, setShowNavigationBlocker] = useState(false);
  const { hasUnsavedChanges, setHasUnsavedChanges, pendingNavigation, setPendingNavigation } = useNavigationBlocker();

  // Store initial state for change detection
  // We use a ref so it doesn't trigger re-renders, but we need it to be stable
  // State (not a ref) so an auto-save can move the baseline and hasChanges recomputes.
  const [initialBannerState, setInitialBannerState] = useState<string>(() => JSON.stringify((initialData && migratePolaroidLayout(initialData)) || {
      ...initialFormDataBase,
      bannerCategory: initialCategory
  }));
  // Draft record id: the edited record, or one generated on the first (auto/manual) draft save of a new banner.
  const draftIdRef = useRef<string | undefined>(editingId);
  const draftExistsRef = useRef<boolean>(!!editingId);
  // New banner that now exists only as an auto-saved draft (deleted again on Discard)
  const [autoSavedNewId, setAutoSavedNewId] = useState<string | undefined>(undefined);
  // Auto-save moves the unsaved-changes baseline, so remember that a draft was written: leaving must still offer Discard
  const [hasAutoSaved, setHasAutoSaved] = useState(false);
  const recordId = editingId || autoSavedNewId;
  const isDraft = initialStatus === 'draft' || !!autoSavedNewId;

  // Change Detection Logic
  const hasChanges = useMemo(() => {
    // 1. Check if any file has been uploaded (Files are always changes since we don't load them from DB)
    if (formData.keyVisualFile || formData.manualBackgroundFile) {
        return true;
    }

    // 2. Compare JSON strings of the rest of the data
    // We create a copy without File objects to avoid inconsistencies
    const currentString = JSON.stringify({
        ...formData,
        keyVisualFile: undefined, 
        manualBackgroundFile: undefined
    });
    
    return currentString !== initialBannerState;
  }, [formData, initialBannerState]);
  // Opening a saved project without touching anything is not an edit: if it only differs from the loaded snapshot because
  // the state got normalised on open (defaults, migrations), absorb that into the baseline so it never becomes a draft.
  const userTouched = useUserTouched(!!editingId);
  useEffect(() => {
    if (!editingId || userTouched.current || !hasChanges || formData.keyVisualFile || formData.manualBackgroundFile) return;
    setInitialBannerState(JSON.stringify({ ...formData, keyVisualFile: undefined, manualBackgroundFile: undefined }));
  }, [editingId, hasChanges, formData]);

  // Force Lock on Step 3
  useEffect(() => {
      if (currentStep === 3 && previewControls?.isUnlocked) {
          // We need to defer this slightly to ensure render cycle is complete or just call it
          // But onToggleLock is a function from LivePreview state. 
          // If we call it, it should trigger state update in LivePreview which will update previewControls via onControlsChange
          previewControls.onToggleLock();
          
          toast.custom((t) => (
            <TiketSnackbar 
                id={t}
                message="Elements locked for background editing" 
                variant="default"
            />
          ), { duration: 2000 });
      }
  }, [currentStep, previewControls?.isUnlocked]); // Only trigger when step changes to 3 or if it's unlocked while in step 3

  // Update navigation blocker context
  useEffect(() => {
    const isEssentialInfoFilled = formData.bannerName?.trim() && formData.verticalCategory;
    setHasUnsavedChanges((hasChanges || hasAutoSaved) && isEssentialInfoFilled);
  }, [hasChanges, hasAutoSaved, formData.bannerName, formData.verticalCategory, setHasUnsavedChanges]);

  // Handle pending navigation when dialog closes
  useEffect(() => {
    if (pendingNavigation && showNavigationBlocker === false) {
      // Dialog was dismissed, so just cancel the navigation
      setPendingNavigation(null);
    }
  }, [showNavigationBlocker, pendingNavigation, setPendingNavigation]);

  // Monitor for pending navigation to show dialog
  useEffect(() => {
    if (pendingNavigation) {
      setShowNavigationBlocker(true);
    }
  }, [pendingNavigation]);

  const isNextDisabled = useMemo(() => {
      if (isSavingDraft) return true;
      
      if (currentStep === 1) {
          if (!formData.bannerName?.trim()) return true;
          // Check if vertical category is selected
          const vertical = formData.verticalCategory;
          if (!vertical || String(vertical).trim().length === 0) return true;
          
          if (nameValidation.status === 'checking') return true;
          if (nameValidation.status === 'invalid') return true;

          // Strict Validation for Product Entry Point
          if (formData.bannerCategory === 'Product Entry Point') {
               if (!formData.platform) return true;
               if (!formData.bannerRatio) return true;
               if (!formData.entryPointVariant) return true;
          }
      }
      
      if (currentStep === 3) {
          if (!hasChanges && !isDraft) return true;
      }
      
      return false;
  }, [
      isSavingDraft, 
      currentStep, 
      nameValidation.status, 
      hasChanges, 
      isDraft, 
      formData.bannerName, 
      formData.verticalCategory, 
      formData.bannerCategory,
      formData.platform,
      formData.bannerRatio,
      formData.entryPointVariant
  ]);

  const validateBannerName = async (name: string) => {
      const trimmedName = name.trim();
      if (!trimmedName) {
          setNameValidation({ status: 'idle' });
          return false;
      }

      setNameValidation({ status: 'checking' });
      
      try {
          const taken = await BannerService.isNameTaken(undefined, trimmedName, draftIdRef.current || undefined);
          if (taken) {
              setNameValidation({ 
                  status: 'invalid', 
                  message: 'Banner name already exists. Please choose another.' 
              });
              return false;
          }
          setNameValidation({ status: 'valid' });
          return true;
      } catch (error) {
          console.error("Name validation failed", error);
          // Fail open or closed? Let's fail open but warn? Or just stay idle?
          // Let's set invalid to be safe or show generic error.
          setNameValidation({ status: 'invalid', message: 'Validation failed. Please try again.' });
          return false;
      }
  };

  const handleNext = async () => {
    if (currentStep === 1) {
      if (!formData.bannerName.trim()) {
        setErrors({ bannerName: 'Input field is required' });
        return;
      }
      
      // Perform validation if not already valid
      // Note: If user typed but didn't blur, status might be idle.
      // Or if user typed and blur is happening now.
      
      let isValid = nameValidation.status === 'valid';
      
      // If idle or invalid (but maybe user changed it and clicked next immediately?)
      // Actually if it's invalid, we shouldn't proceed.
      // If checking, we should wait? 
      // Simplified: Force check if not valid.
      
      if (nameValidation.status !== 'valid') {
          isValid = await validateBannerName(formData.bannerName);
      }
      
      if (!isValid) {
          return;
      }
    }

    if (currentStep < 3) {
      const nextStep = currentStep + 1;
      setCurrentStep(nextStep);
      if (nextStep > maxStepReached) {
        setMaxStepReached(nextStep);
      }
    } else {
      // Step 3: Finish Logic (Refactored)
      
      // CRITICAL: Check if there's a pending remote version that hasn't been synced
      if (remoteVersion) {
        // Force user to review changes before proceeding
        setIsComparisonModalOpen(true);
        toast.custom((t) => (
          <TiketSnackbar 
            id={t} 
            message="Please review changes from other users before finishing." 
            variant="error"
          />
        ));
        return;
      }
      
      const isEditing = !!editingId;
      // Compare with initial name. 
      // Note: initialData might be undefined if creating new, checking safely.
      // If initialData exists, use its name. Else empty string.
      const initialName = initialData?.bannerName || '';
      const isNameUnchanged = initialName === formData.bannerName;

      // Logic:
      // If Edit Mode (or Draft) AND Name is Unchanged -> Show Overwrite Confirmation
      // Else (New Banner OR Renamed) -> Save Immediately
      
      if (isEditing && isNameUnchanged) {
          setIsOverwriteModalOpen(true);
      } else {
          setIsOverwriteMode(false);
          void finishAfterAutoSave();
      }
    }
  };

  // Let an in-flight auto-save land before publishing so it cannot overwrite the published record
  const finishAfterAutoSave = async () => {
      await autoSaveRef.current?.waitForIdle();
      setIsDone(true);
  };

  const handleOverwriteConfirm = () => {
      setIsOverwriteModalOpen(false);
      setIsOverwriteMode(true);
      void finishAfterAutoSave();
  };

  const confirmFinish = () => {
    setIsFinishModalOpen(false);
    void finishAfterAutoSave();
  };

  const handlePreviousStep = () => {
    if (currentStep > 1) {
      setCurrentStep(currentStep - 1);
    }
  };

  const handleGlobalCancel = () => {
      // If Banner Name or Vertical is missing, users can't save anyway, so just exit without confirmation
      const isEssentialInfoFilled = formData.bannerName?.trim() && formData.verticalCategory;

      if ((hasChanges || hasAutoSaved) && isEssentialInfoFilled) {
          setIsExitModalOpen(true);
      } else {
          onBack();
      }
  };

  // Stepper's back chevron: previous step while mid-flow, exit (with unsaved-changes confirm) only from the first step.
  const stepperBack = () => {
      if (currentStep > 1) { handlePreviousStep(); return; }
      handleGlobalCancel();
  };

  const handleStepClick = (stepId: number) => {
    // Allow jump if step is previously reached (non-linear navigation)
    // But if step 1 is invalid, can we jump? 
    // We should probably allow going back to step 1 to fix it. 
    // But going forward should be blocked if step 1 is invalid.
    
    // If we are on Step 1 and it's invalid, we can't leave unless we fix it? 
    // Actually standard stepper usually allows navigation if previously reached.
    // But let's stick to simple logic: Allow navigation if maxStepReached permits.
    if (stepId <= maxStepReached) {
      setCurrentStep(stepId);
    }
  };

  const updateFormData = useCallback((updates: Partial<BannerFormData>) => {
    setFormData(prev => {
        // 2:1 + desktop version: CTA / partner logo / campaign logo toggles are linked both ways between Mobile and Desktop
        if (prev.bannerRatio === 'Landscape (2:1)' && (prev.provideDesktopBanner || updates.provideDesktopBanner)) {
            const pairs: [keyof BannerFormData, keyof BannerFormData][] = [
                ['showPortraitCta', 'desktopCtaEnabled'],
                ['showPartnerLogo', 'desktopShowPartnerLogo'],
                ['showCampaignLogo', 'desktopShowCampaignLogo'],
            ];
            const linked: Record<string, any> = { ...updates };
            pairs.forEach(([m, d]) => {
                if (m in updates && !(d in updates)) linked[d as string] = (updates as any)[m];
                if (d in updates && !(m in updates)) linked[m as string] = (updates as any)[d];
                // switching "Add desktop version?" on: start from the Mobile state
                if (updates.provideDesktopBanner && !prev.provideDesktopBanner && !(d in updates)) linked[d as string] = !!(prev as any)[m];
            });
            updates = linked as Partial<BannerFormData>;
        }
        // Handle Category Switching Defaults
        if (updates.bannerCategory === 'Product Entry Point' && prev.bannerCategory !== 'Product Entry Point') {
             return {
                 ...prev,
                 ...updates,
                 backgroundColor: '#007BFF', // Default B400
                 content: {
                     ...prev.content,
                     en: { ...prev.content.en, headlineFontSize: 14 },
                     id: { ...prev.content.id, headlineFontSize: 14 }
                 }
             };
        }

        // Handle Ratio Switching to Mobile 5:2 (Product Entry Point)
        if (updates.bannerRatio === 'Mobile (5:2)') {
             return {
                 ...prev,
                 ...updates,
                 content: {
                     ...prev.content,
                     en: { ...prev.content.en, headlineFontSize: 14 },
                     id: { ...prev.content.id, headlineFontSize: 14 }
                 }
             };
        }

        // Check if we are in Square (1:1) mode
        const isSquare = (updates.bannerRatio === 'Square (1:1)') || (prev.bannerRatio === 'Square (1:1)' && !updates.bannerRatio);

        // Logic for Automatic Reset Position when switching 2nd discount mode
        if (isSquare && updates.content) {
            // Check if hasSecondDiscount changed for either language
            const prevEnHas = prev.content.en.hasSecondDiscount;
            const prevIdHas = prev.content.id.hasSecondDiscount;
            
            const newEnHas = updates.content.en?.hasSecondDiscount ?? prevEnHas;
            const newIdHas = updates.content.id?.hasSecondDiscount ?? prevIdHas;
            
            // If the state of second discount changed
            if (newEnHas !== prevEnHas || newIdHas !== prevIdHas) {
                const specs = (BANNER_SPECS as any)['Square (1:1)'];
                const hasSecondDiscount = newEnHas || newIdHas;
                const defaults = hasSecondDiscount ? specs.defaults : (specs.defaults_single || specs.defaults);
                const contentDefaults = hasSecondDiscount ? (specs.content_defaults || {}) : (specs.content_defaults_single || {});

                if (defaults) {
                    const newPositions: Record<string, any> = {};
                    Object.keys(defaults).forEach(key => {
                        if (defaults[key]) {
                            newPositions[key] = {
                                x: defaults[key].x,
                                y: defaults[key].y,
                                width: defaults[key].width,
                                height: defaults[key].height
                            };
                        }
                    });
                    
                    // Apply content defaults (Font sizes, Visibility)
                    const newContentEn = {
                        ...prev.content.en,
                        ...(updates.content?.en || {}),
                        ...contentDefaults
                    };
                    const newContentId = {
                        ...prev.content.id,
                        ...(updates.content?.id || {}),
                        ...contentDefaults
                    };
                    
                    // Return with new positions and content
                    return {
                        ...prev,
                        ...updates,
                        content: {
                            en: newContentEn,
                            id: newContentId
                        },
                        elementPositions: newPositions
                    };
                }
            }
        }

        // Clean State Logic for Ratio Switching
        if (updates.bannerRatio && updates.bannerRatio !== prev.bannerRatio) {
            const newRatio = updates.bannerRatio;
            
            // Product Entry Point Specific Logic
            if (prev.bannerCategory === 'Product Entry Point') {
                 // Reset Scale and Position on Ratio Change for Entry Points
                 return {
                     ...prev,
                     ...updates,
                     keyVisualScale: 100,
                     keyVisualPosition: { x: 0, y: 0 } // Default for Entry Point
                 };
            }

            // TypeScript safe access
            const specs = (BANNER_SPECS as any)[newRatio];

            if (newRatio === 'Square (1:1)' && specs) {
                // Detect Single vs Double Discount Mode from previous state
                // Note: If updates contains content, we should use that, but usually ratio switch doesn't change content simultaneously
                const hasSecondDiscount = prev.content.en.hasSecondDiscount || prev.content.id.hasSecondDiscount;
                const defaults = hasSecondDiscount ? specs.defaults : (specs.defaults_single || specs.defaults);
                const contentDefaults = hasSecondDiscount ? (specs.content_defaults || {}) : (specs.content_defaults_single || specs.content_defaults || {});
                
                // 1. Prepare Positions - Iterate all keys in defaults to ensure complete override
                const newPositions: Record<string, any> = {};
                Object.keys(defaults).forEach(key => {
                    if (defaults[key]) {
                        newPositions[key] = {
                            x: defaults[key].x,
                            y: defaults[key].y,
                            width: defaults[key].width,
                            height: defaults[key].height
                        };
                    }
                });

                // 2. Reset Content Styles (Font Size, Color)
                const resetContent = (prevContent: ContentTranslation) => ({
                    ...prevContent,
                    // Font Sizes: Prioritize contentDefaults, fallback to legacy defaults
                    headlineFontSize: contentDefaults.headlineFontSize ?? defaults.headline?.fontSize,
                    discountAmountFontSize: contentDefaults.discountAmountFontSize ?? defaults.discountAmount?.fontSize,
                    currencyFontSize: contentDefaults.currencyFontSize ?? defaults.currencySymbol?.fontSize,
                    prefixFontSize: contentDefaults.prefixFontSize ?? defaults.nudge?.fontSize,
                    additionalLabelFontSize: contentDefaults.additionalLabelFontSize ?? prevContent.additionalLabelFontSize,
                    
                    // Colors
                    headlineColor: defaults.headline?.color,
                    prefixColor: defaults.nudge?.color,
                    discountAmountColor: defaults.discountAmount?.color,
                    unitIconColor: defaults.unitIcon?.color ?? prevContent.unitIconColor ?? '#FEE645',
                    termsColor: defaults.tnc?.color,
                    
                    // Toggles (if defined in defaults)
                    showPrefix: contentDefaults.showPrefix !== undefined ? contentDefaults.showPrefix : prevContent.showPrefix,
                    additionalLabel: contentDefaults.additionalLabel !== undefined ? contentDefaults.additionalLabel : prevContent.additionalLabel,
                    termsAndCondition: contentDefaults.termsAndCondition !== undefined ? contentDefaults.termsAndCondition : prevContent.termsAndCondition,
                });

                return {
                    ...prev,
                    ...updates,
                    headlineType: '1 Headline', // Force single headline mode for Square (1:1)
                    content: {
                        en: resetContent(prev.content.en),
                        id: resetContent(prev.content.id)
                    },
                    elementPositions: newPositions,
                    // 3. Reset Assets
                    productIcon: undefined, // Start fresh
                    showPartnerLogo: false, // Hide partner logos
                    partnerLogos: [], 
                    // 4. Reset Scale/Pos
                    keyVisualScale: 100,
                    keyVisualPosition: { x: 50, y: 50 },
                    // 5. Default Background: placeholder image like Landscape/Portrait; overlay keeps white text legible
                    backgroundType: 'image',
                    gradientOpacity: 100,
                    overlayGradientStop: 35 // Square needs a taller overlay for legibility (legacy ratios default to 10)
                };
            }

            const isLegacyPromoRatio = [
                'Landscape (2:1)',
                'Landscape (16:9)',
                'Portrait (3:4)'
            ].includes(newRatio);

            if (prev.bannerRatio === 'Square (1:1)' && isLegacyPromoRatio) {
                const resetLegacyContent = (prevContent: ContentTranslation) => ({
                    ...prevContent,
                    headlineFontSize: 24,
                    discountAmountFontSize: undefined,
                    currencyFontSize: undefined,
                    prefixFontSize: undefined,
                    additionalLabelFontSize: undefined,
                    termsFontSize: undefined,
                });

                return {
                    ...prev,
                    ...updates,
                    content: {
                        en: resetLegacyContent(prev.content.en),
                        id: resetLegacyContent(prev.content.id)
                    },
                    elementPositions: undefined,
                    productIcon: undefined,
                    backgroundType: 'image',
                    keyVisualScale: 100,
                    keyVisualPosition: { x: 50, y: 50 },
                    gradientOpacity: 100,
                    overlayGradientStop: 10, // reset Square's 35 so Landscape/Portrait keep their default
                    overlayColor: prev.overlayColor || '#000000',
                };
            }
        }

        return { ...prev, ...updates };
    });
    
    // Reset validation state on name change (Separate effect logic moved here for safety)
    if (updates.bannerName !== undefined) {
        setErrors(prev => {
            if (prev.bannerName) return { ...prev, bannerName: undefined };
            return prev;
        });
        setNameValidation({ status: 'idle' });
    }
  }, []);

  const getSafeFormData = () => {
      // In Edit Mode, ensure Ratio and Style match the initial DB value to prevent corruption
      // UNLESS it is Product Entry Point, which allows changing Ratios.
      if (editingId && initialData) {
          const isEntryPoint = formData.bannerCategory === 'Product Entry Point';
          if (isEntryPoint) {
               return formData; // Allow changes to persist
          }

          return {
              ...formData,
              bannerRatio: initialData.bannerRatio,
              bannerStyle: initialData.bannerStyle
          };
      }
      return formData;
  };

  const performLogout = async () => {
      await supabase.auth.signOut();
  };

  const handleLogout = () => {
     if (isDone || !(hasChanges || hasAutoSaved)) {
         performLogout();
     } else {
         setLogoutPending(true);
         setIsExitModalOpen(true);
     }
  };

  const handleSync = (remoteData: BannerFormData) => {
    setFormData(remoteData);
    setRemoteVersion(null);
    setIsComparisonModalOpen(false);
    toast.custom((t) => <TiketSnackbar id={t} message="Synced to latest version. You can continue editing." variant="default" />);
  };

  const handleOverwrite = () => {
    // User explicitly chose to overwrite remote version with their changes
    setRemoteVersion(null);
    setIsComparisonModalOpen(false);
    toast.custom((t) => <TiketSnackbar id={t} message="You will overwrite the latest version when you finish." variant="default" />);
  };

  // Shared draft persistence for manual Save Draft and auto-save. Silent = no toast, no navigation.
  const persistDraft = async ({ silent }: { silent: boolean }) => {
      const { data: { user }, error: authError } = await supabase.auth.getUser();
      if (authError || !user) throw Object.assign(new Error('Not logged in'), { auth: true });

      // Reserve the id before any await so a concurrent manual/auto save targets the same record
      if (!draftIdRef.current) {
        draftIdRef.current = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `draft-${Date.now()}`;
      }
      const bannerId = draftIdRef.current;
      const snapshot = formData;

      // If there is a keyVisualFile, upload it first
      let keyVisualUrl = snapshot.keyVisualUrl || null;
      const uploadedFile = snapshot.keyVisualFile;
      if (uploadedFile) {
         // Determine upload path based on file origin (AI vs Manual)
         const isAI = uploadedFile.name.startsWith('ai_generated_');
         const ext = uploadedFile.name.split('.').pop() || 'png';
         const uniqueFilename = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `bg-${Date.now()}`;
         const path = isAI ? `Assets/AI_Generated/${uniqueFilename}.${ext}` : `Assets/ImageBG/${uniqueFilename}.${ext}`;
         const { url } = await BannerService.uploadImage(uploadedFile, path);
         keyVisualUrl = url;
      }

      // Prepare data for saving
      const safeData = getSafeFormData();
      const draftData = {
        ...safeData,
        keyVisualFile: undefined, // Don't save File object
        manualBackgroundFile: undefined, // Don't save File object
        keyVisualUrl: keyVisualUrl, // Save URL instead
        settingsVersion: snapshot.settingsVersion ?? SETTINGS_VERSION,
        last_step: currentStep // Save current step
      };

      const bannerData = {
        id: bannerId,
        name: snapshot.bannerName || 'Untitled Draft',
        category: snapshot.bannerCategory,
        status: 'draft' as const,
        form_data: draftData,
        created_by: user.id,
        // New record only: an edit by someone else must not take over the creator
        ...(editingId ? {} : { creator_name: userName }),
        // Tag the save as ours so the conflict listener does not flag our own auto-saves
        last_edited_by_id: user.id,
        last_edited_by_name: userName,
        user_avatar: getUserAvatarUrl(user) || userAvatar || null,
        image_url_en: keyVisualUrl || '', // Use raw asset as preview for now
        image_url_id: keyVisualUrl || '',
        product: snapshot.verticalCategory // Add product/vertical info
      };

      // Existing record (edited, or created by an earlier save) -> PUT; otherwise create with the reserved id
      if (draftExistsRef.current) {
           await BannerService.updateBanner(bannerId, bannerData);
      } else {
           await BannerService.saveBanner(bannerData);
           draftExistsRef.current = true;
           if (!editingId) setAutoSavedNewId(bannerId);
      }
      if (silent) setHasAutoSaved(true);
      if (!silent) toast.custom((t) => <TiketSnackbar id={t} message={editingId ? "Draft updated successfully." : "Draft saved successfully."} />);

      if (silent) {
        // Swap the uploaded File for its URL so the next auto-save does not upload it again
        const savedForm = { ...snapshot, keyVisualFile: undefined, keyVisualUrl: keyVisualUrl || snapshot.keyVisualUrl };
        if (uploadedFile) {
          setFormData(prev => prev.keyVisualFile === uploadedFile ? { ...prev, keyVisualFile: undefined, keyVisualUrl: keyVisualUrl || prev.keyVisualUrl } : prev);
        }
        // Move the unsaved-changes baseline to what was just saved
        setInitialBannerState(JSON.stringify({ ...savedForm, keyVisualFile: undefined, manualBackgroundFile: undefined }));
      }
  };

  const handleSaveDraft = async (shouldLogout = false) => {
    try {
      setIsSavingDraft(true);
      await autoSaveRef.current?.waitForIdle();
      await persistDraft({ silent: false });

      if (shouldLogout) {
          await performLogout();
      } else {
          onBack(undefined, 'drafts');
      }
    } catch (error: any) {
      console.error('Save draft error:', error);
      toast.custom((t) => <TiketSnackbar id={t} message={error?.auth ? "You must be logged in to save drafts" : "Failed to save draft"} variant="error" />);
      setIsSavingDraft(false);
    }
  };

  // Discard: a new banner that only exists as an auto-saved draft is deleted again
  // An existing project goes back to the state it was opened in (a published one was never overwritten by auto-save)
  const original = useOriginalBanner(editingId);
  const discardAutoSavedDraft = async () => {
      autoSaveRef.current?.stop();
      const id = autoSavedNewId || (!editingId && draftExistsRef.current ? draftIdRef.current : undefined);
      if (id) BannerService.deleteBanner(id, { permanent: true }).catch(err => console.error('Failed to delete auto-saved draft:', err));
      if (editingId) { await autoSaveRef.current?.waitForIdle(); await original.restore(); }
  };

  // Auto-save to Drafts (same requirements as the manual Save as Draft button)
  const autoSave = useAutoSaveDraft({
      enabled: original.canAutoSave && !isDone && !isSavingDraft && !!formData.bannerName?.trim() && !!formData.verticalCategory && nameValidation.status !== 'invalid',
      isDirty: hasChanges,
      changeKey: formData,
      save: () => persistDraft({ silent: true }),
  });
  const autoSaveRef = useRef(autoSave);
  autoSaveRef.current = autoSave;

  if (isDone) {
    return (
      <SuccessScreen 
        formData={getSafeFormData()} 
        onBackToList={(msg) => onBack(msg, 'category')}
        userName={userName}
        userAvatar={userAvatar}
        onSave={() => {
          onBack(undefined, 'category');
        }}
        overwriteMode={isOverwriteMode}
        editingId={recordId}
        initialStatus={autoSavedNewId ? 'draft' : initialStatus}
        onLogout={handleLogout}
        onBackToEdit={() => { setIsDone(false); setIsOverwriteMode(false); }}
      />
    );
  }

  const getStepTitle = () => {
    switch (currentStep) {
      case 1: return 'Select Layout';
      case 2: return 'Content nudge';
      case 3: return 'Key visual & logo';
      default: return '';
    }
  };

  const steps: TiketStepItem[] = [
    { id: 1, label: 'Select Layout' },
    { id: 2, label: 'Content nudge' },
    { id: 3, label: 'Key visual & logo' },
  ];

  return (
    // overflow-x-clip (not hidden) so this div does not become a scroll container — that would break the sticky EN/ID tabs.
    // --sticky-base = height of the fixed Header when it is rendered here; --sticky-top (set on the card) = base + the sticky breadcrumb.
    <div
      className={`min-h-screen bg-[#f8f9fd] flex flex-col relative w-full overflow-x-clip ${embedded ? 'pt-[64px]' : ''}`}
      style={{ '--sticky-base': embedded ? '0px' : '80px' } as React.CSSProperties}
    >
      <FontStyles />
      {/* Top Menu / Header */}
      {!embedded && (
        <Header 
            compact
            flat={scrolled}
            fullWidth 
            showLogo 
            hideSearch 
            userName={userName} 
            userId={userId}
            userAvatar={userAvatar}
            onLogout={handleLogout}
            presenceUsers={presenceUsers}
        />
      )}

      {/* Conflict Alert */}
      {remoteVersion && (
        <div className={`fixed z-30 bg-blue-50 border-b border-blue-100 px-6 py-3 flex items-center justify-center shadow-sm w-full gap-4 transition-all duration-300 ${embedded ? 'top-[0px]' : 'top-[80px]'}`}>
            <div className="flex items-center gap-2 text-blue-800">
                <Info size={18} />
                <span className="font-medium text-sm">{remoteVersion.userName} has just saved a new version of this banner.</span>
            </div>
            <button
                onClick={() => setIsComparisonModalOpen(true)}
                className="text-blue-600 font-bold text-sm hover:underline"
            >
                View Changes
            </button>
            <button
                onClick={() => setRemoteVersion(null)}
                className="ml-4 text-blue-400 hover:text-blue-600"
            >
                <span className="sr-only">Dismiss</span>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
            </button>
        </div>
      )}

      {/* Main Content Area */}
      <div className={`${embedded ? '' : 'mt-[104px]'} w-full max-w-[1200px] mx-auto px-[24px] pb-[40px] flex flex-col gap-[24px]`}>
        
        {/* Breadcrumbs & Steps */}
        <div className="flex flex-col gap-[8px] items-start">
          <TiketBreadcrumb
            items={[
              { label: 'Banners' },
              { label: categoryDisplayLabels[formData.bannerCategory] || formData.bannerCategory, href: `/banners/${formData.bannerCategory}` },
              { label: `${editingId ? 'Edit Banner' : 'Create New Banner'}${formData.bannerRatio ? ` · ${formData.bannerRatio}` : ''}` },
            ]}
          />
          <TiketStepper
            steps={steps}
            currentStep={currentStep}
            maxStepReached={maxStepReached}
            onStepClick={handleStepClick}
            onBack={stepperBack}
          />
        </div>

        {/* Scrolled state only: compact bar under the header with the banner name + steps */}
        <div
          ref={stepBarRef}
          className={`fixed ${embedded ? 'top-[0px]' : 'top-[80px]'} left-0 right-0 z-[44] bg-white border-b border-[#e9ebef] ${stepBarShadow ? STICKY_SHADOW : ''} h-[80px] transition-all duration-200 ${scrolled ? 'opacity-100 translate-y-0' : 'opacity-0 -translate-y-2 pointer-events-none'}`}
        >
          <div className="max-w-[1200px] mx-auto px-[24px] h-full flex flex-col justify-center py-[16px] gap-[8px]">
            <span className="text-[16px] font-semibold leading-[20px] text-[#303135] truncate">{formData.bannerName?.trim() || 'Untitled banner'}</span>
            <TiketStepper
              steps={steps}
              currentStep={currentStep}
              maxStepReached={maxStepReached}
              onStepClick={handleStepClick}
              size="compact"
              onBack={stepperBack}
            />
          </div>
        </div>

        {/* Main Card Container */}
        {/* items-start: the right preview column must size to its own content, not stretch to match
            the left form column's height — stretching left a tall blank scrollable tail below the preview.
            The divider below is a separate self-stretch element so it still spans the full row height
            (whichever column is taller) instead of stopping at the shorter column's own content height. */}
        <div className="bg-white rounded-[12px] shadow-[0px_2px_8px_0px_rgba(48,49,53,0.16)] w-full flex items-start min-h-[600px]" style={{ '--sticky-top': 'calc(var(--sticky-base) + 80px)' } as React.CSSProperties}>
           {/* Left Side: Form */}
           <div className="flex-1 flex flex-col max-w-[680px]">
             {/* Header */}
             <div className="pt-[24px] px-[24px] pb-[16px] border-b border-[#d8dce8]">
               <h2 className="text-[18px] font-bold text-[#303135] leading-[24px]">
                  {getStepTitle()}
               </h2>
             </div>
             {/* Form Content */}
             <div className="p-[24px] flex-1">
                {currentStep === 1 && (
                  <FormStepConfig 
                    formData={formData} 
                    onChange={updateFormData} 
                    error={errors.bannerName || (nameValidation.status === 'invalid' ? nameValidation.message : undefined)}
                    validationState={nameValidation}
                    onValidateName={validateBannerName}
                    isEditMode={!!editingId}
                  />
                )}
                {currentStep === 2 && (
                  <FormStep2 
                    formData={formData} 
                    onChange={updateFormData} 
                    activeTab={activeTab}
                    deviceTab={deviceTab}
                    onDeviceTabChange={setDeviceTab}
                    onTabChange={setActiveTab}
                    isTranslating={isTranslating}
                    setIsTranslating={setIsTranslating}
                  />
                )}
                {currentStep === 3 && (
                  <FormStep3 formData={formData} onChange={updateFormData} deviceTab={deviceTab} onDeviceTabChange={setDeviceTab} />
                )}
             </div>
           </div>

           {/* Divider: self-stretch so it always spans the full row height, even though each column above sizes to its own content */}
           <div className="w-px self-stretch bg-[#d8dce8] shrink-0" />

           {/* Right Side: Preview — the whole column is sticky (self-start, so it has the full card height to travel in),
               capped to the viewport below the header + stepper, and scrolls internally if taller. Inside the content box --sticky-top is
               reset to 0 so LivePreview's All / Mobile / Desktop bar pins to the top of this scroll box. */}
           <div
             className="flex-1 min-w-0 flex flex-col bg-white rounded-tr-[12px] rounded-br-[12px] sticky top-[var(--sticky-top)] self-start max-h-[calc(100vh-var(--sticky-top))] overflow-y-auto"
           >
              {/* Header */}
              <div className="pt-[24px] px-[24px] pb-[16px] border-b border-[#d8dce8] flex items-center justify-between">
                 <h2 className="text-[18px] font-bold text-[#303135] leading-[24px]">Preview</h2>
                 
              </div>
              {/* Preview Content */}
              <div className="p-[24px] min-w-0 flex flex-col gap-[24px]" style={{ '--sticky-top': '0px' } as React.CSSProperties}>
                 <LivePreview 
                   formData={formData} 
                   onChange={updateFormData} 
                   currentStep={currentStep + 1}
                   onControlsChange={setPreviewControls}
                   activeTab={activeTab}
                   deviceTab={previewTab}
                   onDeviceTabChange={setPreviewTab}
                   isTranslating={isTranslating}
                 />
              </div>
           </div>
        </div>

        {/* Main CTA */}
        <div className="flex justify-between items-center w-full">
            {/* Left Group: Exit/Save Actions */}
            <div className="flex items-center gap-4">
                <button 
                  type="button"
                  onClick={handleGlobalCancel}
                  disabled={isSavingDraft}
                  className="h-[52px] px-[24px] bg-[#ffe5e5] rounded-[8px] flex items-center justify-center text-[18px] font-bold text-[#ef4444] hover:bg-[#fecaca] transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>

                {currentStep >= 1 && hasChanges && formData.bannerName?.trim() && formData.verticalCategory && (
                    <button 
                      type="button"
                      onClick={() => handleSaveDraft(false)}
                      disabled={isSavingDraft}
                      className="h-[52px] px-[24px] bg-[#e7f2ff] rounded-[8px] flex items-center justify-center text-[18px] font-bold text-[#007bff] hover:bg-[#d1e6ff] transition-colors disabled:opacity-50 disabled:cursor-not-allowed gap-2"
                    >
                      {isSavingDraft && (
                         <svg className="animate-spin h-5 w-5" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                           <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                           <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                         </svg>
                      )}
                      Save as Draft
                    </button>
                )}
                <AutoSaveIndicator status={autoSave.status} lastSavedAt={autoSave.lastSavedAt} />
            </div>

            {/* Right Group: Navigation Actions */}
            <div className="flex items-center gap-4">
                {currentStep > 1 && (
                    <button 
                      type="button"
                      onClick={handlePreviousStep}
                      disabled={isSavingDraft}
                      className="h-[52px] px-[24px] bg-[#e7f2ff] rounded-[8px] flex items-center justify-center text-[18px] font-bold text-[#007bff] hover:bg-[#d1e6ff] transition-colors disabled:opacity-50"
                    >
                      Previous
                    </button>
                )}

                <button 
                  type="button"
                  onClick={handleNext}
                  disabled={isNextDisabled}
                  title={currentStep === 3 && (!hasChanges && !isDraft) ? "No changes have been made." : ""}
                  className="h-[52px] min-w-[140px] px-6 bg-[#007BFF] rounded-[8px] flex items-center justify-center text-[18px] font-bold text-white hover:bg-[#0064D2] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {nameValidation.status === 'checking' ? (
                     <svg className="animate-spin h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                       <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                       <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                     </svg>
                  ) : (
                     currentStep === 3 ? 'Finish' : 'Next'
                  )}
                </button>
            </div>
        </div>
      </div>
      {/* Finish Confirmation Modal */}
      {isFinishModalOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-[12px] w-[480px] shadow-2xl animate-in fade-in zoom-in duration-200">
            {/* Header */}
            <div className="flex items-center justify-between p-[24px] border-b border-[#e8eaee]">
              <div className="flex items-center gap-3">
                 <div className="w-10 h-10 rounded-full bg-blue-50 flex items-center justify-center text-[#007BFF]">
                    <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                 </div>
                 <h3 className="text-[20px] font-bold text-[#303135]">
                    Finish Creation?
                 </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsFinishModalOpen(false)}
                className="text-[#71747d] hover:text-[#303135] transition-colors"
              >
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>

            {/* Content */}
            <div className="p-[24px]">
              <p className="text-[16px] text-[#4D4F56] leading-relaxed">
                Please double check your work. Are you sure you want to finish creating this banner?
              </p>
              <div className="mt-4 bg-[#f8f9fd] p-4 rounded-lg">
                 <div className="text-sm text-[#71747d] mb-1">Banner Name</div>
                 <div className="font-bold text-[#303135]">{formData.bannerName || 'Untitled Banner'}</div>
              </div>
            </div>

            {/* Footer */}
            <div className="flex items-center justify-end gap-3 p-[24px] border-t border-[#e8eaee]">
              <button
                type="button"
                onClick={() => setIsFinishModalOpen(false)}
                className="h-[44px] px-[24px] bg-white border border-[#d8dce8] text-[#4D4F56] text-[16px] font-bold rounded-[8px] hover:bg-[#f4f7fe] transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmFinish}
                className="h-[44px] px-[24px] bg-[#007BFF] text-white text-[16px] font-bold rounded-[8px] hover:bg-[#0064D2] transition-colors shadow-sm"
              >
                Finish
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Overwrite Confirmation Modal */}
      {isOverwriteModalOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-[12px] w-[480px] shadow-2xl animate-in fade-in zoom-in duration-200 border-2 border-orange-100">
            {/* Header */}
            <div className="flex items-center justify-between p-[24px] border-b border-[#e8eaee]">
              <div className="flex items-center gap-3">
                 <div className="w-10 h-10 rounded-full bg-orange-50 flex items-center justify-center text-orange-600">
                    <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                    </svg>
                 </div>
                 <h3 className="text-[20px] font-bold text-[#303135]">
                    Overwrite Existing Banner?
                 </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsOverwriteModalOpen(false)}
                className="text-[#71747d] hover:text-[#303135] transition-colors"
              >
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>

            {/* Content */}
            <div className="p-[24px]">
              <p className="text-[16px] text-[#4D4F56] leading-relaxed">
                You are about to update the existing banner <strong>'{formData.bannerName}'</strong>. Do you want to overwrite it or rename it?
              </p>
            </div>

            {/* Footer */}
            <div className="flex items-center justify-end gap-3 p-[24px] border-t border-[#e8eaee]">
              <button
                type="button"
                onClick={() => {
                    setIsOverwriteModalOpen(false);
                    setCurrentStep(1); // Go to Rename Step (Step 1)
                }}
                className="h-[44px] px-[24px] bg-white border border-[#d8dce8] text-[#4D4F56] text-[16px] font-bold rounded-[8px] hover:bg-[#f4f7fe] transition-colors"
              >
                Rename
              </button>
              <button
                type="button"
                onClick={handleOverwriteConfirm}
                className="h-[44px] px-[24px] bg-orange-600 text-white text-[16px] font-bold rounded-[8px] hover:bg-orange-700 transition-colors shadow-sm"
              >
                Yes, Overwrite
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Exit Confirmation Modal */}
      {isExitModalOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-[12px] w-[480px] shadow-2xl animate-in fade-in zoom-in duration-200">
            {/* Header */}
            <div className="flex items-center justify-between p-[24px] border-b border-[#e8eaee]">
              <div className="flex items-center gap-3">
                 <div className="w-10 h-10 rounded-full bg-amber-50 flex items-center justify-center text-amber-600">
                    <AlertTriangle size={24} strokeWidth={2} />
                 </div>
                 <h3 className="text-[20px] font-bold text-[#303135]">
                    You have unsaved changes
                 </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsExitModalOpen(false);
                  setLogoutPending(false);
                }}
                className="text-[#71747d] hover:text-[#303135] transition-colors"
              >
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>

            {/* Content */}
            <div className="p-[24px]">
              <p className="text-[16px] text-[#71747d] leading-relaxed">
                {logoutPending 
                   ? (editingId ? "Your changes to this banner will be lost if you log out. Choose the action you want to take:" : "The banner you created will be lost if you log out. Choose the action you want to take:")
                   : (editingId ? "Your changes to this banner will be lost if you leave this page. Choose the action you want to take:" : "The banner you created will be lost if you leave this page. Choose the action you want to take:")
                }
              </p>
            </div>

            {/* Footer */}
            <div className="flex flex-col gap-2 p-[24px] pt-0">
               <div className="flex gap-2 w-full">
                  <button
                    type="button"
                    onClick={() => {
                        setIsExitModalOpen(false);
                        setLogoutPending(false);
                    }}
                    className="flex-1 h-[48px] px-[24px] bg-[#e7f2ff] border border-[#e7f2ff] text-[#007bff] text-[16px] font-bold rounded-[8px] hover:bg-[#d1e6ff] transition-colors flex items-center justify-center gap-2"
                  >
                    <Edit3 size={16} />
                    Continue Editing
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSaveDraft(logoutPending)}
                    disabled={isSavingDraft}
                    className="flex-1 h-[48px] px-[24px] bg-[#007BFF] text-white text-[16px] font-bold rounded-[8px] hover:bg-[#0064D2] transition-colors shadow-sm flex items-center justify-center gap-2 disabled:opacity-50"
                  >
                    {isSavingDraft ? (
                      <>
                        <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                        Saving...
                      </>
                    ) : (
                      <>
                        <Save size={16} />
                        Save as Draft
                      </>
                    )}
                  </button>
               </div>
               <button
                type="button"
                onClick={async () => {
                   await discardAutoSavedDraft();
                   if (logoutPending) performLogout();
                   else onBack();
                }}
                className="w-full h-[48px] px-[24px] text-[#d4183d] text-[16px] font-bold rounded-[8px] transition-colors flex items-center justify-center gap-2"
                style={{ backgroundColor: '#FFDFDF', borderColor: '#FFDFDF' }}
              >
                <Trash2 size={16} />
                {editingId ? 'Discard Changes' : 'Discard Banner'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Comparison Modal */}
      {remoteVersion && (
        <ComparisonModal 
            isOpen={isComparisonModalOpen}
            onClose={() => setIsComparisonModalOpen(false)}
            currentFormData={formData}
            remoteBannerId={remoteVersion.bannerId}
            remoteUserName={remoteVersion.userName}
            onSync={handleSync}
            onOverwrite={handleOverwrite}
        />
      )}

      {/* Navigation Blocker Dialog */}
      {showNavigationBlocker && (
        <NavigationBlockerDialog
          isOpen={showNavigationBlocker}
          onClose={() => {
            setShowNavigationBlocker(false);
            setPendingNavigation(null);
          }}
          onDiscard={async () => {
            await discardAutoSavedDraft();
            setHasUnsavedChanges(false);
            setShowNavigationBlocker(false);
            if (pendingNavigation) {
              pendingNavigation();
              setPendingNavigation(null);
            }
          }}
          onContinueEditing={() => {
            setShowNavigationBlocker(false);
            setPendingNavigation(null);
          }}
          onSaveAsDraft={async () => {
            await handleSaveDraft(false);
            setHasUnsavedChanges(false);
            setShowNavigationBlocker(false);
            if (pendingNavigation) {
              pendingNavigation();
              setPendingNavigation(null);
            }
          }}
          isSaving={isSavingDraft}
        />
      )}
    </div>
  );
}