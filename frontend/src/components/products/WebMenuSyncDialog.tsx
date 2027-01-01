'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Globe, Loader2 } from 'lucide-react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import api from '@/lib/api';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useFormatDate } from '@/hooks/useFormatDate';

type FieldChange = {
  field: 'name' | 'description' | 'category';
  from: string | null;
  to: string | null;
};

interface WebMenuPlan {
  newCategories: { webId: string; name: string }[];
  create: { webId: string; name: string; category: string; price: number; active: boolean }[];
  link: { webId: string; productId: string; name: string; posName: string }[];
  priceFills: { webId: string; productId: string; name: string; from: number; to: number }[];
  updates: { webId: string; productId: string; name: string; changes: FieldChange[] }[];
  decisions: {
    webId: string;
    name: string;
    category: string;
    reason: 'ambiguous' | 'no_match';
    candidates: { id: string; name: string }[];
  }[];
  notInWeb: { productId: string; name: string }[];
  totalChanges: number;
}

interface WebMenuSyncDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApplied: () => void;
}

const CREATE = 'create';

function errorCode(error: unknown): string | undefined {
  return (error as { response?: { data?: { code?: string } } })?.response?.data?.code;
}

export function WebMenuSyncDialog({ open, onOpenChange, onApplied }: WebMenuSyncDialogProps) {
  const t = useTranslations('products');
  const tCommon = useTranslations('common');
  const fmt = useFormatCurrency();
  const { formatDateTime } = useFormatDate();
  const [reviewRun, setReviewRun] = useState(0);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<WebMenuPlan | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const loading = open && !plan && !error;

  const messageFor = useCallback(
    (code: string | undefined) => {
      if (code === 'offline_mode') return t('webMenuOfflineMode');
      if (code === 'offline' || code === 'http') return t('webMenuOffline');
      if (code === 'invalid') return t('webMenuInvalid');
      if (code === 'preview_expired') return t('webMenuExpired');
      return t('webMenuFailed');
    },
    [t],
  );

  // State only settles in async continuations, once the review request answers.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    Promise.all([api.get('/web-menu/status').catch(() => null), api.post('/web-menu/preview')])
      .then(([status, { data }]) => {
        if (cancelled) return;
        const next = data.plan as WebMenuPlan;
        setLastSyncAt(status?.data?.lastSyncAt ?? null);
        setPlan(next);
        setToken(data.token);
        setChoices(
          Object.fromEntries(
            next.decisions.map((d) => [d.webId, d.reason === 'no_match' ? CREATE : '']),
          ),
        );
      })
      .catch((err) => {
        if (!cancelled) setError(messageFor(errorCode(err)));
      });
    return () => {
      cancelled = true;
    };
  }, [open, reviewRun, messageFor]);

  const resetReview = () => {
    setError(null);
    setPlan(null);
    setToken(null);
    setChoices({});
  };

  const reviewAgain = () => {
    resetReview();
    setReviewRun((run) => run + 1);
  };

  const close = () => {
    onOpenChange(false);
    resetReview();
  };

  const apply = async () => {
    if (!plan || !token) return;
    setApplying(true);
    try {
      const decisions = Object.fromEntries(
        Object.entries(choices).map(([webId, value]) => [
          webId,
          value === CREATE ? { action: 'create' } : { action: 'link', productId: value },
        ]),
      );
      const { data } = await api.post('/web-menu/apply', { token, decisions });
      toast.success(t('webMenuApplied', { count: data.result.totalChanges }));
      onApplied();
      close();
    } catch (err) {
      setPlan(null);
      setToken(null);
      setError(messageFor(errorCode(err)));
    } finally {
      setApplying(false);
    }
  };

  const fieldLabel = (field: FieldChange['field']) =>
    field === 'name'
      ? t('fieldName')
      : field === 'description'
        ? t('categoryDescription')
        : t('fieldCategory');

  const newProducts =
    plan?.create.filter((c) => !plan.decisions.some((d) => d.webId === c.webId)) ?? [];
  const pendingDecision = plan?.decisions.some((d) => !choices[d.webId]) ?? false;
  const canApply = Boolean(plan && token && plan.totalChanges > 0 && !pendingDecision && !applying);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !applying && close()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Globe size={18} />
            {t('webMenuTitle')}
          </DialogTitle>
          <DialogDescription className="space-y-1 pt-1 text-start">
            <span className="block">{t('webMenuIntro')}</span>
            {lastSyncAt && (
              <span className="block text-xs">
                {t('webMenuLastSync', { date: formatDateTime(lastSyncAt) })}
              </span>
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[60vh] space-y-4 overflow-y-auto pe-1 text-sm">
          {loading && (
            <p className="flex items-center gap-2 text-muted-foreground">
              <Loader2 size={16} className="animate-spin" /> {tCommon('loading')}
            </p>
          )}
          {error && (
            <p className="rounded-md bg-red-50 p-3 text-red-700 dark:bg-red-950 dark:text-red-200">
              {error}
            </p>
          )}
          {plan && plan.totalChanges === 0 && plan.decisions.length === 0 && (
            <p className="text-muted-foreground">{t('webMenuNoChanges')}</p>
          )}

          {plan && plan.decisions.length > 0 && (
            <Section title={t('webMenuDecisions', { count: plan.decisions.length })} highlight>
              {plan.decisions.map((d) => (
                <li key={d.webId} className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    <span className="font-medium">{d.name}</span>
                    <span className="text-muted-foreground"> · {d.category}</span>
                  </span>
                  <select
                    className="rounded-md border bg-background px-2 py-1"
                    value={choices[d.webId] ?? ''}
                    onChange={(e) => setChoices((prev) => ({ ...prev, [d.webId]: e.target.value }))}
                  >
                    {d.reason === 'ambiguous' && (
                      <option value="" disabled>
                        {t('webMenuChoose')}
                      </option>
                    )}
                    <option value={CREATE}>{t('webMenuCreateNew')}</option>
                    {d.candidates.map((c) => (
                      <option key={c.id} value={c.id}>
                        {t('webMenuLinkTo', { name: c.name })}
                      </option>
                    ))}
                  </select>
                </li>
              ))}
            </Section>
          )}

          {plan && plan.newCategories.length > 0 && (
            <Section title={t('webMenuNewCategories', { count: plan.newCategories.length })}>
              {plan.newCategories.map((c) => (
                <li key={c.webId}>{c.name}</li>
              ))}
            </Section>
          )}

          {newProducts.length > 0 && (
            <Section title={t('webMenuCreate', { count: newProducts.length })}>
              {newProducts.map((c) => (
                <li key={c.webId} className="flex justify-between gap-2">
                  <span>
                    {c.name}
                    <span className="text-muted-foreground"> · {c.category}</span>
                    {!c.active && (
                      <span className="ms-2 rounded bg-muted px-1.5 text-xs">
                        {t('webMenuInactive')}
                      </span>
                    )}
                  </span>
                  <span className="tabular-nums">{fmt(c.price)}</span>
                </li>
              ))}
            </Section>
          )}

          {plan && plan.link.length > 0 && (
            <Section title={t('webMenuLink', { count: plan.link.length })}>
              {plan.link.map((l) => (
                <li key={l.webId}>
                  {l.posName}
                  {l.posName !== l.name && (
                    <span className="text-muted-foreground"> ↔ {l.name}</span>
                  )}
                </li>
              ))}
            </Section>
          )}

          {plan && plan.priceFills.length > 0 && (
            <Section title={t('webMenuPriceFills', { count: plan.priceFills.length })}>
              {plan.priceFills.map((p) => (
                <li key={p.webId} className="flex justify-between gap-2">
                  <span>{p.name}</span>
                  <span className="tabular-nums">
                    {fmt(p.from)} → {fmt(p.to)}
                  </span>
                </li>
              ))}
            </Section>
          )}

          {plan && plan.updates.length > 0 && (
            <Section title={t('webMenuUpdates', { count: plan.updates.length })}>
              {plan.updates.map((u) => (
                <li key={u.webId}>
                  <span className="font-medium">{u.name}</span>
                  <span className="text-muted-foreground">
                    {' · '}
                    {u.changes.map((c) => fieldLabel(c.field)).join(', ')}
                  </span>
                </li>
              ))}
            </Section>
          )}

          {plan && plan.notInWeb.length > 0 && (
            <Section title={t('webMenuNotInWeb', { count: plan.notInWeb.length })}>
              {plan.notInWeb.map((p) => (
                <li key={p.productId} className="text-muted-foreground">
                  {p.name}
                </li>
              ))}
            </Section>
          )}

          {plan && plan.totalChanges > 0 && (
            <p className="text-xs text-muted-foreground">{t('webMenuBackupNote')}</p>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={applying}>
            {tCommon('close')}
          </Button>
          {error ? (
            <Button onClick={reviewAgain} disabled={loading}>
              {t('webMenuRetry')}
            </Button>
          ) : (
            <Button onClick={() => void apply()} disabled={!canApply}>
              {applying && <Loader2 size={16} className="me-1 animate-spin" />}
              {t('webMenuApply')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Section({
  title,
  highlight,
  children,
}: {
  title: string;
  highlight?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      className={
        highlight
          ? 'rounded-md border border-amber-300 bg-amber-50 p-3 dark:border-amber-700 dark:bg-amber-950'
          : ''
      }
    >
      <h3 className="mb-1 font-semibold">{title}</h3>
      <ul className="space-y-1">{children}</ul>
    </section>
  );
}
