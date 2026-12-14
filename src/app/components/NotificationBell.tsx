import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell } from 'lucide-react';
import { supabase } from '../../utils/supabase/client';
import { NotificationService, type AppNotification } from '../../services/notificationService';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { REVIEW_ITEMS, parseReviewNote } from '../../utils/reviewNote';
import { BannerService } from '../../services/bannerService';
import { STATUS_COLORS } from '../../utils/statusColors';

const POLL_MS = 30_000;
/** Fired on window when the server pinged me (a review, a publish…): lists and sidebar counts reload in place. */
export const DATA_CHANGED_EVENT = 'tdslab:data-changed';
const CATEGORY_SLUG: Record<string, string> = { 'TTD Promo Asset': 'ttd-promo-asset' };

/** What happened to an asset after someone asked for its review (looked up live, the notification itself never changes). */
type Outcome = { status: string; reviewedBy?: string; decision?: string } | 'deleted';

// Status label (same colours as the asset badges) + who did it; the asset name is shown on its own line, no quotes
function labelOf(n: AppNotification, outcome?: Outcome): { label: string; className: string; byline: string } {
  // A review request that is already handled: say how, in the colour of what happened
  if (n.type === 'approval_requested' && outcome) {
    if (outcome === 'deleted') return { label: 'No longer waiting', className: STATUS_COLORS.neutral, byline: `Submitted by ${n.actorName}` };
    const by = outcome.reviewedBy ? ` by ${outcome.reviewedBy}` : '';
    if (outcome.decision === 'changes_requested') return { label: 'Changes requested', className: STATUS_COLORS.changesRequested, byline: `Sent back${by}` };
    return { label: outcome.status === 'published' ? 'Published' : 'Approved', className: STATUS_COLORS.approved, byline: `Approved${by}` };
  }
  switch (n.type) {
    case 'approval_requested': return { label: 'Ready for approval', className: STATUS_COLORS.waiting, byline: `Submitted by ${n.actorName}` };
    // Approving publishes the asset
    case 'approved': return n.note
      ? { label: 'Adjusted & published', className: STATUS_COLORS.approved, byline: `Adjusted and approved by ${n.actorName}` }
      : { label: 'Published', className: STATUS_COLORS.approved, byline: `Approved by ${n.actorName}` };
    case 'changes_requested': return { label: 'Changes requested', className: STATUS_COLORS.changesRequested, byline: `Requested by ${n.actorName}` };
    // FYI: a member published a minor change (copy, small nudge) without approval; it is listed in To review > Changes
    case 'copy_edited':
    case 'minor_change': return { label: 'Minor change', className: STATUS_COLORS.info, byline: `Published by ${n.actorName}, no approval needed` };
    default: return { label: 'Update', className: STATUS_COLORS.neutral, byline: n.actorName };
  }
}

function timeAgo(iso: string) {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

// Always rendered. No notifications = empty dropdown and no badge.
/**
 * variant "sidebar" (default): a menu row at the bottom of the sidebar.
 * variant "header": a bell icon for screens without the sidebar (create flows), next to the profile in the header.
 */
export function NotificationBell({ isCollapsed = false, variant = 'sidebar' }: { isCollapsed?: boolean; variant?: 'sidebar' | 'header' }) {
  const navigate = useNavigate();
  const [items, setItems] = useState<AppNotification[]>([]);
  const [open, setOpen] = useState(false);
  // bannerId -> outcome, only for review requests that are no longer waiting
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const unread = items.filter((n) => !n.read).length;

  const load = useCallback(async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) return;
    let list: AppNotification[];
    try { list = await NotificationService.list(session.access_token); } catch { return; /* transient: keep the last list */ }

    // Review requests: check whether the asset is still waiting (someone may have reviewed it already)
    const ids = [...new Set(list.filter((n) => n.type === 'approval_requested').map((n) => n.bannerId))];
    const found: Record<string, Outcome> = {};
    await Promise.all(ids.map(async (id) => {
      try {
        const b: any = await BannerService.getBanner(id);
        // null = deleted, or sent back and now the creator's private draft (404): either way no longer waiting for review
        if (!b) found[id] = 'deleted';
        else if (b.status !== 'ready_for_approval') found[id] = { status: b.status, reviewedBy: b.approval?.reviewedByName, decision: b.approval?.decision };
      } catch { /* unknown: leave it as it is */ }
    }));
    // A handled request needs nothing from me: mark it read so it stops counting in the badge
    const handled = list.filter((n) => n.type === 'approval_requested' && found[n.bannerId] && !n.read);
    handled.forEach((n) => NotificationService.markRead(session.access_token, n.key).catch(() => {}));
    setOutcomes(found);
    setItems(list.map((n) => (handled.includes(n) ? { ...n, read: true } : n)));
  }, []);

  useEffect(() => {
    load();
    // Safety net: browsers slow timers down in background tabs, so this alone can lag by minutes
    const timer = window.setInterval(load, POLL_MS);
    // Coming back to the tab / window: check at once
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);

    // Instant: the server pings `notify:{userId}` (no content) whenever it creates a notification for me
    let channel: ReturnType<typeof supabase.channel> | null = null;
    let cancelled = false;
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (cancelled || !session?.user?.id) return;
      channel = supabase.channel(`notify:${session.user.id}`).on('broadcast', { event: 'new' }, () => {
        load();
        window.dispatchEvent(new Event(DATA_CHANGED_EVENT));
      }).subscribe();
    });

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      if (channel) supabase.removeChannel(channel);
    };
  }, [load]);

  useEffect(() => { if (open) load(); }, [open, load]);

  const openItem = async (n: AppNotification) => {
    setOpen(false);
    setItems((prev) => prev.map((x) => (x.key === n.key ? { ...x, read: true } : x)));
    const { data: { session } } = await supabase.auth.getSession();
    if (session?.access_token && !n.read) NotificationService.markRead(session.access_token, n.key).catch(() => {});
    // ?highlight selects the asset and opens its Inspector. Waiting for review -> Approval > To review,
    // approved -> Approval > Approved (ready to publish), sent back -> Drafts (it is a draft again).
    const id = encodeURIComponent(n.bannerId);
    const outcome = outcomes[n.bannerId];
    if (n.type === 'approval_requested' && outcome && outcome !== 'deleted' && outcome.status === 'published') navigate(`/banners/${CATEGORY_SLUG[n.category || ''] || 'ttd-promo-asset'}?highlight=${id}`);
    else if (n.type === 'approval_requested' && outcome) navigate('/banners/approval');
    else if (n.type === 'approval_requested') navigate(`/banners/approval?tab=to_review&highlight=${id}`);
    // Approved = published: open it in its category list (only TTD Promo Asset has approval for now)
    else if (n.type === 'copy_edited' || n.type === 'minor_change') navigate(`/banners/approval?tab=changes&highlight=${id}`);
    else if (n.type === 'approved') navigate(`/banners/${CATEGORY_SLUG[n.category || ''] || 'ttd-promo-asset'}?highlight=${id}`);
    else navigate(`/banners/drafts?highlight=${id}`);
  };

  const markAll = async () => {
    setItems((prev) => prev.map((x) => ({ ...x, read: true })));
    const { data: { session } } = await supabase.auth.getSession();
    if (session?.access_token) NotificationService.markAllRead(session.access_token).catch(() => {});
  };

  const panel = (
    <>
            <div className="flex items-center justify-between border-b border-[#e8eaee] px-4 py-3">
              <span className="text-[14px] font-bold text-[#303135]">Notifications</span>
              {unread > 0 && <button type="button" onClick={markAll} className="text-[12px] font-bold text-[#007BFF] hover:underline">Mark all as read</button>}
            </div>
            {items.length === 0 ? (
              <p className="px-4 py-8 text-center text-[13px] text-[#71747d]">No notifications yet</p>
            ) : (
              <ul className="max-h-[331px] overflow-y-auto divide-y divide-[#e8eaee]">
                {/* A basic item is 87px (86 + 1px divider): 331px shows 3.8 of them, so the cut-off one hints there is more to scroll */}
                {items.map((n) => (
                  <li key={n.key}>
                    <button type="button" onClick={() => openItem(n)} className={`w-full px-4 py-3 text-left hover:bg-gray-50 ${n.read ? '' : 'bg-[#f2f8ff]'}`}>
                      {(() => {
                        const { label, className, byline } = labelOf(n, outcomes[n.bannerId]);
                        const request = n.type === 'changes_requested' ? parseReviewNote(n.note) : null;
                        return (
                          <>
                            <div className="flex items-center justify-between gap-2">
                              <span className={`inline-flex items-center rounded-[6px] px-[8px] py-[2px] text-[12px] font-bold leading-[16px] whitespace-nowrap ${className}`}>{label}</span>
                              <span className="text-[11px] text-[#9a9da6] whitespace-nowrap">{timeAgo(n.createdAt)}</span>
                            </div>
                            <p className="mt-[6px] text-[14px] font-bold leading-[20px] text-[#303135] truncate">{n.bannerName}</p>
                            <p className="text-[12px] leading-[16px] text-[#71747d]">{byline}</p>
                            {(n.type === 'copy_edited' || n.type === 'minor_change') && n.note && (
                              <ul className="mt-1 flex flex-col gap-[2px] text-[12px] leading-[16px] text-[#303135]">
                                {n.note.split('\n').map((line, i) => <li key={i}>{line}</li>)}
                              </ul>
                            )}
                            {request && (
                              <ul className="mt-1 flex flex-col gap-[2px] text-[12px] leading-[16px]">
                                {REVIEW_ITEMS.filter((i) => request.items[i.id] || request.marks[i.id]).map((i) => (
                                  <li key={i.id} className="text-[#303135]">
                                    <b>{i.label}</b> <span className="text-[#c62828]">{request.items[i.id]}</span>
                                    {request.marks[i.id] && <span className="text-[#71747d]">{request.items[i.id] ? ' · ' : ''}marked on banner</span>}
                                  </li>
                                ))}
                                {request.general && <li className="text-[#71747d] whitespace-pre-line">{request.general}</li>}
                              </ul>
                            )}
                          </>
                        );
                      })()}
                    </button>
                  </li>
                ))}
              </ul>
            )}
    </>
  );

  if (variant === 'header') {
    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
            className={`relative flex size-[40px] shrink-0 items-center justify-center rounded-full transition-colors ${open ? 'bg-[#e7f2ff]' : 'hover:bg-gray-100'}`}
          >
            <Bell size={20} color={open ? '#007BFF' : '#4D4F56'} fill={open ? '#007BFF' : '#4D4F56'} />
            {unread > 0 && (
              <span className="absolute right-[2px] top-[2px] flex h-[16px] min-w-[16px] items-center justify-center rounded-full bg-[#ef4444] px-[4px] text-[10px] font-bold leading-none text-white">
                {unread > 9 ? '9+' : unread}
              </span>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent side="bottom" align="end" className="w-[320px] p-0 overflow-hidden">
          {panel}
        </PopoverContent>
      </Popover>
    );
  }

  // Same structure and spacing as the other sidebar menu items (e.g. Settings): 20px icon + 14px label.
  // Same markup as the other menu items (grid + 10px vertical padding + 40px indicator slot), so it is exactly 40px tall.
  // A divider line sits above it (separate 1px element); User Info (later in the DOM, white background) must not overlap it.
  return (
    <div className="shrink-0 bg-white flex flex-col items-start w-full z-10">
      <div className="h-px w-full bg-[#d8dce8]" />
      <Popover open={open} onOpenChange={setOpen}>
        <div className={`${isCollapsed ? 'grid-cols-[max-content]' : 'grid-cols-[minmax(0,1fr)]'} grid-rows-[max-content] inline-grid leading-[0] place-items-start w-full mt-[12px]`}>
          {/* Same right padding as User Info below, so the unread badge lines up with its chevron */}
          <div className={`[grid-area:1_/_1] bg-transparent flex flex-col items-start overflow-clip py-[10px] ${
            isCollapsed ? 'ml-[30px] pl-0 pr-0' : 'ml-[28px] pl-0 pr-[16px] w-[calc(100%-28px)]'
          }`}>
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
                className={`flex gap-[8px] items-start w-full cursor-pointer transition-colors ${
                  isCollapsed ? 'hover:bg-gray-100 rounded-lg p-1' : ''
                }`}
              >
                <div className="relative size-[20px] shrink-0">
                  <Bell size={20} color={open ? '#007BFF' : '#4D4F56'} fill={open ? '#007BFF' : '#4D4F56'} />
                  {isCollapsed && unread > 0 && <span className="absolute -right-[2px] -top-[2px] size-[8px] rounded-full bg-[#ef4444]" />}
                </div>
                {!isCollapsed && (
                  <>
                    <p className={`${open ? 'font-bold text-[#007BFF]' : 'font-normal text-[#303135]'} leading-[20px] text-[14px] flex-1 min-w-0 text-left`}>
                      Notifications
                    </p>
                    {unread > 0 && (
                      <span className="flex min-w-[20px] h-[20px] items-center justify-center rounded-full bg-[#ef4444] px-[6px] text-[11px] font-bold leading-none text-white">
                        {unread > 9 ? '9+' : unread}
                      </span>
                    )}
                  </>
                )}
              </button>
            </PopoverTrigger>
          </div>
          {/* Indicator slot (kept transparent) so the row is 40px tall like the menu items */}
          <div className="[grid-area:1_/_1] bg-transparent h-[40px] ml-0 mt-0 w-[4px]" />
        </div>
        <PopoverContent side={isCollapsed ? 'right' : 'top'} align="start" className="w-[320px] p-0 overflow-hidden">
          {panel}
        </PopoverContent>
      </Popover>
    </div>
  );
}
