import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useLoad, usePoll } from '../../hooks';
import { arr, clockTime, dateOnly, dateTime, humanize, pick, rupees } from '../../fmt';
import { EXAM_FEE } from '../../reference';
import { Stamp, type IconName } from '../../ui';

/* payments: an order is CREATED → PENDING (an attempt is out) → PAID; FAILED can be paid again. */
export const orderId = (o: any) => String(pick(o, 'id', 'orderId') ?? '');
export const orderStatus = (o: any) => String(pick(o, 'status') ?? '').toUpperCase();
export const isPaid = (o: any) => orderStatus(o) === 'PAID';
const byNewest = (a: any, b: any) => String(pick(b, 'createdAt') ?? '').localeCompare(String(pick(a, 'createdAt') ?? ''));

/* admit-cards: ISSUED (download link), QUEUED (run + position, maybe replacing an old version), NOT_AVAILABLE. */
export type CardKind = 'ready' | 'queued' | 'replacing' | 'none';
export function cardKind(c: any): CardKind {
  const s = String(pick(c, 'status') ?? '').toUpperCase();
  if (s === 'ISSUED') return 'ready';
  if (s === 'QUEUED') return pick(c, 'replacing') ? 'replacing' : 'queued';
  return 'none';
}

export function cardStamp(c: any) {
  const kind = c ? cardKind(c) : 'none';
  const version = Number(pick(c, 'version') ?? 0);
  if (kind === 'ready') return <Stamp tone="ok">Ready, version {version || 1}</Stamp>;
  if (kind === 'queued') return <Stamp tone="info">Being generated</Stamp>;
  if (kind === 'replacing') return <Stamp tone="warn">Being replaced</Stamp>;
  return c ? <Stamp tone="neutral">Not issued yet</Stamp> : null;
}

/** The exam-fee order that counts: the paid one, else the newest. */
export function feeState(app: any, feeOrders: any[]) {
  const paid = feeOrders.find(isPaid);
  const latest = paid ?? feeOrders[0];
  const st = latest ? orderStatus(latest) : '';
  return { paid, latest, st, waived: app?.waiverEligible === true };
}

export function feeStamp({ waived, paid, processing, st }: { waived: boolean; paid: any; processing: boolean; st: string }) {
  if (waived) return <Stamp tone="ok">Fee waived</Stamp>;
  if (paid) return <Stamp tone="ok">Paid {rupees(paid, EXAM_FEE)}</Stamp>;
  if (processing) return <Stamp tone="warn">Processing</Stamp>;
  if (st === 'FAILED') return <Stamp tone="danger">Payment failed</Stamp>;
  return <Stamp tone="neutral">Not paid</Stamp>;
}

export const intentTitle = (n: any) => {
  const kind = String(pick(n, 'kind') ?? '');
  if (kind === 'RESULT') return `Result published${pick(n, 'revisionNo') != null ? ` (revision ${pick(n, 'revisionNo')})` : ''}`;
  if (kind === 'CARD_REISSUED') return 'New admit card issued';
  if (kind === 'SELECTION') return `Selection changed${pick(n, 'revisionNo') != null ? ` (revision ${pick(n, 'revisionNo')})` : ''}`;
  return humanize(kind || 'Message');
};

export const messageIcon = (n: any): IconName => {
  const kind = String(pick(n, 'kind') ?? '');
  return kind === 'RESULT' ? 'award' : kind === 'CARD_REISSUED' ? 'card' : kind === 'SELECTION' ? 'landmark' : 'mail';
};

/** "SMS delivered 12 Mar, 10:02; WhatsApp sent …", or when a held message will go out. */
export function deliveryText(n: any): string {
  const attempts: any[] = arr(n, 'attempts');
  if (attempts.length) {
    return attempts
      .map((t) => {
        const ch = String(t.channel) === 'WHATSAPP' ? 'WhatsApp' : String(t.channel ?? '');
        const when = t.deliveredAt ?? t.sentAt ?? t.queuedAt;
        return `${ch} ${humanize(t.status).toLowerCase()} ${when ? `${dateOnly(when)}, ${clockTime(when, false)}` : ''}`.trim();
      })
      .join('; ');
  }
  if (String(pick(n, 'status')) === 'HELD' || pick(n, 'releaseAt')) return `Will be sent ${pick(n, 'releaseAt') ? `at ${dateTime(pick(n, 'releaseAt'))}` : 'at the published minute'}`;
  return humanize(pick(n, 'status'));
}

/* ---------- data: each page loads only what it shows ---------- */

export function useApplication() {
  return useLoad(() => api('registration', '/applications/me'));
}

export function useSeat() {
  return useLoad(() => api('exam-ops', '/seats/me'));
}

export function useResult() {
  return useLoad(() => api('public-query', '/results/me'));
}

export function useMessages() {
  return usePoll(() => api('notifications', '/notifications/me'), 30000);
}

/** Your payment orders; checks every 4 s while an attempt is out, else every 30 s. */
/**
 * Hosted checkout (Dodo Payments test mode): the pay call answers 202 CHECKOUT with the gateway's
 * page. Sends the candidate there; returns false when there is nothing to open (the simulator).
 */
export function goToCheckout(r: { status: number; data: any }): boolean {
  const url = pick(r.data, 'checkoutUrl');
  if (r.status === 202 && pick(r.data, 'status') === 'CHECKOUT' && typeof url === 'string' && /^https:\/\//.test(url)) {
    window.location.assign(url);
    return true;
  }
  return false;
}

/**
 * Back from the gateway's page (?order=<id>): ask payments to check that order with the gateway
 * now, a few times while the gateway catches up, then tidy the address bar. The redirect's own
 * query string is never trusted: only the gateway's answer to payments settles the order.
 */
export function useReturnFromCheckout(reload: () => void) {
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const id = params.get('order');
    if (!id) return;
    window.history.replaceState(null, '', window.location.pathname);
    let stopped = false;
    (async () => {
      for (const wait of [0, 2500, 6000, 12000]) {
        await new Promise((r) => setTimeout(r, wait));
        if (stopped) return;
        const o = await api('payments', `/orders/${encodeURIComponent(id)}/refresh`, { body: {} }).catch(() => null);
        reload();
        if (o && orderStatus(o) !== 'PENDING') return;
      }
    })();
    return () => {
      stopped = true;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
}

export function useOrders() {
  const [fast, setFast] = useState(false);
  const orders = usePoll(() => api('payments', '/orders/me'), fast ? 4000 : 30000);
  const list: any[] = arr(orders.data, 'orders');
  const pending = list.some((o) => orderStatus(o) === 'PENDING');
  useEffect(() => setFast(pending), [pending]);
  const feeOrders = list.filter((o) => pick(o, 'purpose') === 'EXAM_FEE').sort(byNewest);
  return { orders, list, feeOrders, pending };
}

/** Your admit card; checks every 5 s while it is in the queue, else every minute. */
export function useCard() {
  const [fast, setFast] = useState(false);
  const card = usePoll(() => api('admit-cards', '/cards/me'), fast ? 5000 : 60000);
  const kind = card.data ? cardKind(card.data) : 'none';
  useEffect(() => setFast(kind === 'queued' || kind === 'replacing'), [kind]);
  return card;
}

/** Your objections; checks every 5 s while a payment is out, else every minute. */
export function useObjections(fast: boolean) {
  return usePoll(() => api('scoring', '/objections/me'), fast ? 5000 : 60000);
}
