'use client';

import { useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { MasterPinPrompt } from './MasterPinPrompt';
import { AlertTriangle } from 'lucide-react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import api from '@/lib/api';

const CONFIRM_PHRASE = 'CLEAR SALES';

interface ClearSalesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ClearSalesDialog({ open, onOpenChange }: ClearSalesDialogProps) {
  const t = useTranslations('settings');
  const tCommon = useTranslations('common');
  const [phrase, setPhrase] = useState('');
  const [includeCustomers, setIncludeCustomers] = useState(true);
  const [includeCatalog, setIncludeCatalog] = useState(false);
  const [showPinPrompt, setShowPinPrompt] = useState(false);

  const reset = () => {
    setPhrase('');
    setIncludeCustomers(true);
    setIncludeCatalog(false);
    setShowPinPrompt(false);
  };

  const close = () => {
    reset();
    onOpenChange(false);
  };

  const handlePinSubmit = async (pin: string) => {
    try {
      const { data } = await api.post('/db-tools/clear-sales', {
        master_pin: pin,
        confirmation_phrase: CONFIRM_PHRASE,
        include_customers: includeCustomers,
        include_catalog: includeCatalog,
      });
      close();
      toast.success(t('clearSalesDone'));
      if (data.localBackupFailed) {
        toast.error(t('clearSalesLocalBackupFailed'), { duration: 6000 });
      }
      setTimeout(() => window.location.reload(), data.localBackupFailed ? 6000 : 1200);
      return { success: true };
    } catch {
      return { success: false, error: t('clearSalesFailed') };
    }
  };

  return (
    <>
      <Dialog open={open && !showPinPrompt} onOpenChange={(next) => !next && close()}>
        <DialogContent className="sm:max-w-md" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-red-600">
              <AlertTriangle size={18} />
              {t('clearSales')}
            </DialogTitle>
            <DialogDescription className="space-y-2 pt-2 text-start">
              <span className="block">{t('clearSalesDialogBody')}</span>
              <span className="block">{t('clearSalesDialogKeeps')}</span>
              <span className="block font-medium text-foreground">
                {t('initializeDialogBackup')}
              </span>
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <label className="flex items-start gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4"
                checked={includeCustomers}
                onChange={(e) => setIncludeCustomers(e.target.checked)}
              />
              <span>{t('clearSalesIncludeCustomers')}</span>
            </label>
            <label className="flex items-start gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4"
                checked={includeCatalog}
                onChange={(e) => setIncludeCatalog(e.target.checked)}
              />
              <span>
                <span className="block">{t('clearSalesIncludeCatalog')}</span>
                <span className="block text-muted-foreground">
                  {t('clearSalesIncludeCatalogHint')}
                </span>
              </span>
            </label>
          </div>

          <div className="space-y-2">
            <Label htmlFor="clear-sales-confirm">
              {t('initializeTypeConfirm', { phrase: CONFIRM_PHRASE })}
            </Label>
            <Input
              id="clear-sales-confirm"
              value={phrase}
              onChange={(e) => setPhrase(e.target.value)}
              placeholder={CONFIRM_PHRASE}
              autoComplete="off"
            />
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={close}>
              {tCommon('cancel')}
            </Button>
            <Button
              variant="destructive"
              disabled={phrase.trim().toUpperCase() !== CONFIRM_PHRASE}
              onClick={() => setShowPinPrompt(true)}
            >
              {tCommon('continue')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <MasterPinPrompt
        open={open && showPinPrompt}
        mode="verify"
        title={t('masterPin')}
        description={t('clearSalesMasterPinPrompt')}
        onCancel={() => setShowPinPrompt(false)}
        onSubmit={handlePinSubmit}
      />
    </>
  );
}
