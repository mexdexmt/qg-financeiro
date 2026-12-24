import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  EyeOff,
  FileSpreadsheet,
  FileUp,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import { api, generateIdempotencyKey } from '../../api/client';
import type {
  Account,
  CommitStatementImportResponse,
  PreviewStatementImportResponse,
  StatementImportFormat,
  Visibility,
} from '../../api/types';
import { Badge, VisibilityBadge } from '../../components/Badge';
import { Modal } from '../../components/Modal';
import { MoneyAmount } from '../../components/MoneyAmount';
import { usePrivacy } from '../../context/PrivacyContext';
import { useI18n } from '../../i18n/I18nContext';

const MAX_IMPORT_BYTES = 524_288; // 512 KiB

// Strictly tree-shaken out of production frontend/dist/ bundles via import.meta.env.DEV
const DEV_SAMPLE_CSV = import.meta.env.DEV
  ? {
      filename: 'extrato-exemplo.csv',
      content: [
        'Data;Descricao;Valor',
        '15/03/2026;Supermercado Central;-350,00',
        '16/03/2026;Salario Mensal;8.000,00',
        '18/03/2026;Energia Eletrica;-245,80',
      ].join('\n'),
    }
  : null;

export interface ImportStatementModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceId: string;
  accounts: Account[];
  onImported: () => void;
}

type WizardStep = 'upload' | 'preview' | 'complete';

function detectFormatFromFilename(filename: string): StatementImportFormat | null {
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith('.csv')) {
    return 'CSV';
  }
  if (lower.endsWith('.ofx') || lower.endsWith('.qfx')) {
    return 'OFX';
  }
  return null;
}

function sanitizeClientFilename(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? 'statement.csv';
  const cleaned = base.replace(/^[\s=+\-@\t\r]+/, '').trim();
  return (cleaned || 'statement.csv').slice(0, 120);
}

export function ImportStatementModal({
  isOpen,
  onClose,
  workspaceId,
  accounts,
  onImported,
}: ImportStatementModalProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { locale, t, formatDate, formatApiError } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [step, setStep] = useState<WizardStep>('upload');
  const [dragging, setDragging] = useState(false);

  // Step 1 fields
  const [filename, setFilename] = useState('');
  const [fileBytes, setFileBytes] = useState(0);
  const [fileContent, setFileContent] = useState('');
  const [format, setFormat] = useState<StatementImportFormat>('CSV');
  const [targetAccountId, setTargetAccountId] = useState('');
  const [incomeAccountId, setIncomeAccountId] = useState('');
  const [expenseAccountId, setExpenseAccountId] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('PRIVATE');

  // Step 2 preview & selection
  const [preview, setPreview] = useState<PreviewStatementImportResponse | null>(null);
  const [selectedFingerprints, setSelectedFingerprints] = useState<Set<string>>(new Set());
  const [idempotencyKey, setIdempotencyKey] = useState('');

  // Step 3 commit result
  const [commitResult, setCommitResult] = useState<{
    data: CommitStatementImportResponse;
    replayed: boolean;
  } | null>(null);

  // Status
  const [analyzing, setAnalyzing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const activeAssets = useMemo(
    () => accounts.filter((a) => a.type === 'ASSET' && !a.is_archived),
    [accounts],
  );

  const targetAccount = useMemo(
    () => activeAssets.find((a) => a.id === targetAccountId) ?? null,
    [activeAssets, targetAccountId],
  );

  const activeCurrency = targetAccount?.currency ?? 'BRL';

  const compatibleIncomes = useMemo(
    () =>
      accounts.filter(
        (a) => a.type === 'INCOME' && !a.is_archived && a.currency === activeCurrency,
      ),
    [accounts, activeCurrency],
  );

  const compatibleExpenses = useMemo(
    () =>
      accounts.filter(
        (a) => a.type === 'EXPENSE' && !a.is_archived && a.currency === activeCurrency,
      ),
    [accounts, activeCurrency],
  );

  const selectedIncomeAccount = useMemo(
    () => compatibleIncomes.find((a) => a.id === incomeAccountId) ?? null,
    [compatibleIncomes, incomeAccountId],
  );

  const selectedExpenseAccount = useMemo(
    () => compatibleExpenses.find((a) => a.id === expenseAccountId) ?? null,
    [compatibleExpenses, expenseAccountId],
  );

  const sharedVisibilityConflict = useMemo(() => {
    if (visibility !== 'SHARED') {
      return false;
    }
    return (
      targetAccount?.visibility === 'PRIVATE' ||
      selectedIncomeAccount?.visibility === 'PRIVATE' ||
      selectedExpenseAccount?.visibility === 'PRIVATE'
    );
  }, [visibility, targetAccount, selectedIncomeAccount, selectedExpenseAccount]);

  const resetWizard = () => {
    const defaultAsset = activeAssets[0] ?? null;
    const defaultCurr = defaultAsset?.currency ?? 'BRL';
    const defaultInc = accounts.find(
      (a) => a.type === 'INCOME' && !a.is_archived && a.currency === defaultCurr,
    );
    const defaultExp = accounts.find(
      (a) => a.type === 'EXPENSE' && !a.is_archived && a.currency === defaultCurr,
    );

    setStep('upload');
    setDragging(false);
    setFilename('');
    setFileBytes(0);
    setFileContent('');
    setFormat('CSV');
    setTargetAccountId(defaultAsset?.id ?? '');
    setIncomeAccountId(defaultInc?.id ?? '');
    setExpenseAccountId(defaultExp?.id ?? '');
    setVisibility(
      defaultAsset?.visibility === 'SHARED' &&
        defaultInc?.visibility === 'SHARED' &&
        defaultExp?.visibility === 'SHARED'
        ? 'SHARED'
        : 'PRIVATE',
    );
    setPreview(null);
    setSelectedFingerprints(new Set());
    setIdempotencyKey(generateIdempotencyKey());
    setCommitResult(null);
    setErrorMsg(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  useEffect(() => {
    if (isOpen) {
      resetWizard();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, workspaceId]);

  // Keep income/expense aligned when target account currency changes
  useEffect(() => {
    if (!targetAccount) {
      return;
    }
    if (!compatibleIncomes.some((a) => a.id === incomeAccountId)) {
      setIncomeAccountId(compatibleIncomes[0]?.id ?? '');
    }
    if (!compatibleExpenses.some((a) => a.id === expenseAccountId)) {
      setExpenseAccountId(compatibleExpenses[0]?.id ?? '');
    }
  }, [targetAccount, compatibleIncomes, compatibleExpenses, incomeAccountId, expenseAccountId]);

  const handleLoadFile = async (file: File) => {
    setErrorMsg(null);

    const detected = detectFormatFromFilename(file.name);
    if (!detected) {
      setErrorMsg(t.imports.errUnsupportedExtension);
      return;
    }

    if (file.size > MAX_IMPORT_BYTES) {
      setErrorMsg(t.imports.errFileTooLarge);
      return;
    }

    try {
      const text = await file.text();
      const utf8ByteLength = new TextEncoder().encode(text).byteLength;
      if (utf8ByteLength > MAX_IMPORT_BYTES) {
        setErrorMsg(t.imports.errFileTooLarge);
        return;
      }
      setFilename(sanitizeClientFilename(file.name));
      setFileBytes(utf8ByteLength);
      setFileContent(text);
      setFormat(detected);
    } catch {
      setErrorMsg(t.imports.errReadFile);
    }
  };

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      void handleLoadFile(file);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void handleLoadFile(file);
    }
  };

  const handleClearFile = () => {
    setFilename('');
    setFileBytes(0);
    setFileContent('');
    setErrorMsg(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleAnalyzeSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!fileContent.trim() || !filename) {
      setErrorMsg(t.imports.errFileRequired);
      return;
    }
    if (!targetAccountId) {
      setErrorMsg(t.imports.errSelectTargetAccount);
      return;
    }
    if (!incomeAccountId || !expenseAccountId) {
      setErrorMsg(t.imports.errSelectCounterAccounts);
      return;
    }
    if (sharedVisibilityConflict) {
      setErrorMsg(t.imports.sharedVisibilityWarning);
      return;
    }

    setAnalyzing(true);
    try {
      const res = await api.previewStatementImport({
        workspace_id: workspaceId,
        target_account_id: targetAccountId,
        format,
        content: fileContent,
      });
      setPreview(res);
      const readyFingerprints = new Set<string>(
        res.rows.filter((r) => !r.is_duplicate).map((r) => r.external_fingerprint),
      );
      setSelectedFingerprints(readyFingerprints);
      setIdempotencyKey(generateIdempotencyKey());
      setStep('preview');
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setAnalyzing(false);
    }
  };

  const toggleRowSelection = (fingerprint: string) => {
    setSelectedFingerprints((prev) => {
      const next = new Set(prev);
      if (next.has(fingerprint)) {
        next.delete(fingerprint);
      } else {
        next.add(fingerprint);
      }
      return next;
    });
    setIdempotencyKey(generateIdempotencyKey());
  };

  const handleSelectAllReady = () => {
    if (!preview) {
      return;
    }
    setSelectedFingerprints(
      new Set(preview.rows.filter((r) => !r.is_duplicate).map((r) => r.external_fingerprint)),
    );
    setIdempotencyKey(generateIdempotencyKey());
  };

  const handleClearSelection = () => {
    setSelectedFingerprints(new Set());
    setIdempotencyKey(generateIdempotencyKey());
  };

  const selectedRowsForCommit = useMemo(() => {
    if (!preview) {
      return [];
    }
    return preview.rows
      .filter((r) => !r.is_duplicate && selectedFingerprints.has(r.external_fingerprint))
      .map((r) => ({
        external_fingerprint: r.external_fingerprint,
        effective_date: r.effective_date,
        amount_cents: r.amount_cents,
        description: r.description,
      }));
  }, [preview, selectedFingerprints]);

  const handleCommit = async () => {
    if (!preview || selectedRowsForCommit.length === 0) {
      return;
    }
    setErrorMsg(null);
    setCommitting(true);
    try {
      const res = await api.commitStatementImport(
        {
          workspace_id: workspaceId,
          target_account_id: targetAccountId,
          default_income_account_id: incomeAccountId,
          default_expense_account_id: expenseAccountId,
          visibility,
          format: preview.format,
          filename: sanitizeClientFilename(filename),
          rows: selectedRowsForCommit,
        },
        idempotencyKey,
      );
      setCommitResult(res);
      setStep('complete');
      onImported();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setCommitting(false);
    }
  };

  const stepIndex = step === 'upload' ? 0 : step === 'preview' ? 1 : 2;
  const stepLabels = [t.imports.step1Label, t.imports.step2Label, t.imports.step3Label];

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t.imports.modalTitle}
      subtitle={t.imports.modalSubtitle}
      maxWidthClass="max-w-3xl"
    >
      <div className="space-y-5">
        {/* 3-Step Progress Strip */}
        <ol className="grid grid-cols-3 gap-2">
          {stepLabels.map((label, idx) => {
            const active = idx === stepIndex;
            const done = idx < stepIndex;
            return (
              <li
                key={label}
                className={`flex items-center justify-center rounded-xl border px-3 py-2 text-center text-[11px] font-semibold transition-colors ${
                  active
                    ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                    : done
                      ? 'border-[#FFD8BF] bg-[#FFF8F3] text-[#D9480F]'
                      : 'border-[#E2E8F0] bg-[#F9FAFC] text-[#64748B]'
                }`}
              >
                <span className="truncate">{label}</span>
              </li>
            );
          })}
        </ol>

        {errorMsg ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#DC2626]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {/* STEP 1: UPLOAD & CONFIG */}
        {step === 'upload' ? (
          <form onSubmit={(e) => void handleAnalyzeSubmit(e)} className="space-y-4">
            {/* Dropzone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
              className={`rounded-2xl border-2 border-dashed p-5 text-center transition-colors ${
                dragging
                  ? 'border-[#FF5500] bg-[#FFF0E6]/70'
                  : filename
                    ? 'border-[#FFD8BF] bg-[#FFF8F3]'
                    : 'border-[#CBD5E1] bg-[#F9FAFC] hover:border-[#FF8533]'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.ofx,.qfx,text/csv,application/x-ofx"
                onChange={handleFileInputChange}
                className="sr-only"
                id="statement-import-file-input"
              />

              {filename ? (
                <div className="flex flex-wrap items-center justify-between gap-3 text-left">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                      <FileSpreadsheet className="h-5 w-5" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-[11px] font-medium text-[#64748B]">
                        {t.imports.selectedFileLabel}
                      </p>
                      <p className="truncate text-xs font-bold text-[#111317]">{filename}</p>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <Badge tone="orange">{format}</Badge>
                        <span className="font-num text-[11px] text-[#64748B]">
                          {Math.max(1, Math.round(fileBytes / 1024))} KB
                        </span>
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleClearFile}
                    className="inline-flex items-center gap-1 rounded-xl border border-[#E2E8F0] bg-white px-3 py-1.5 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC] hover:text-[#111317]"
                  >
                    <X className="h-3.5 w-3.5" />
                    <span>{t.imports.clearFileCta}</span>
                  </button>
                </div>
              ) : (
                <div className="space-y-2.5">
                  <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                    <FileUp className="h-5 w-5" />
                  </div>
                  <div>
                    <p className="text-xs font-semibold text-[#111317]">
                      {t.imports.dropzoneTitle}
                    </p>
                    <p className="mt-0.5 text-[11px] text-[#64748B]">
                      {t.imports.dropzoneSubtitle}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                    <label
                      htmlFor="statement-import-file-input"
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#E64D00]"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      <span>{t.imports.chooseFileCta}</span>
                    </label>

                    {DEV_SAMPLE_CSV ? (
                      <button
                        type="button"
                        onClick={() => {
                          setErrorMsg(null);
                          setFilename(DEV_SAMPLE_CSV.filename);
                          setFileContent(DEV_SAMPLE_CSV.content);
                          setFileBytes(new TextEncoder().encode(DEV_SAMPLE_CSV.content).byteLength);
                          setFormat('CSV');
                        }}
                        className="inline-flex items-center gap-1 rounded-xl border border-[#FFD8BF] bg-white px-3 py-2 text-xs font-medium text-[#D9480F] hover:bg-[#FFF0E6]"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>
                          {locale === 'pt-BR'
                            ? 'Carregar exemplo CSV'
                            : 'Load sample CSV'}
                        </span>
                      </button>
                    ) : null}
                  </div>
                </div>
              )}
            </div>

            {/* Accounts & Visibility Config */}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label
                  htmlFor="import-target-account"
                  className="mb-1 block text-xs font-semibold text-[#111317]"
                >
                  {t.imports.targetAccountLabel}
                </label>
                {activeAssets.length === 0 ? (
                  <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                    {t.imports.noAssetAccountHint}
                  </p>
                ) : (
                  <select
                    id="import-target-account"
                    value={targetAccountId}
                    onChange={(e) => setTargetAccountId(e.target.value)}
                    className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                  >
                    {activeAssets.map((acct) => (
                      <option key={acct.id} value={acct.id}>
                        {acct.name} ({acct.currency} · {t.enums.visibility[acct.visibility]})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div>
                <label
                  htmlFor="import-income-account"
                  className="mb-1 block text-xs font-semibold text-[#111317]"
                >
                  {t.imports.incomeAccountLabel}
                </label>
                {compatibleIncomes.length === 0 ? (
                  <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
                    {t.imports.noIncomeAccountHint(activeCurrency)}
                  </p>
                ) : (
                  <select
                    id="import-income-account"
                    value={incomeAccountId}
                    onChange={(e) => setIncomeAccountId(e.target.value)}
                    className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                  >
                    {compatibleIncomes.map((acct) => (
                      <option key={acct.id} value={acct.id}>
                        {acct.name} ({t.enums.visibility[acct.visibility]})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div>
                <label
                  htmlFor="import-expense-account"
                  className="mb-1 block text-xs font-semibold text-[#111317]"
                >
                  {t.imports.expenseAccountLabel}
                </label>
                {compatibleExpenses.length === 0 ? (
                  <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
                    {t.imports.noExpenseAccountHint(activeCurrency)}
                  </p>
                ) : (
                  <select
                    id="import-expense-account"
                    value={expenseAccountId}
                    onChange={(e) => setExpenseAccountId(e.target.value)}
                    className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                  >
                    {compatibleExpenses.map((acct) => (
                      <option key={acct.id} value={acct.id}>
                        {acct.name} ({t.enums.visibility[acct.visibility]})
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            {/* Visibility Switch */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] px-3.5 py-2.5">
              <span className="text-xs font-semibold text-[#111317]">
                {t.imports.visibilityLabel}
              </span>
              <div className="inline-flex rounded-xl border border-[#E2E8F0] bg-white p-0.5 text-xs">
                {(['PRIVATE', 'SHARED'] as const).map((vis) => (
                  <button
                    key={vis}
                    type="button"
                    onClick={() => setVisibility(vis)}
                    className={`rounded-lg px-3 py-1 font-semibold transition-colors ${
                      visibility === vis
                        ? 'bg-[#FF5500] text-white'
                        : 'text-[#64748B] hover:text-[#111317]'
                    }`}
                  >
                    {t.enums.visibility[vis]}
                  </button>
                ))}
              </div>
            </div>

            {sharedVisibilityConflict ? (
              <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t.imports.sharedVisibilityWarning}</span>
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2 border-t border-[#E2E8F0] pt-4">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC]"
              >
                {t.common.cancel}
              </button>
              <button
                type="submit"
                disabled={
                  analyzing ||
                  !fileContent ||
                  !targetAccountId ||
                  !incomeAccountId ||
                  !expenseAccountId ||
                  sharedVisibilityConflict
                }
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <span>{analyzing ? t.imports.analyzingCta : t.imports.analyzeCta}</span>
              </button>
            </div>
          </form>
        ) : null}

        {/* STEP 2: PREVIEW & DEDUPLICATION TABLE */}
        {step === 'preview' && preview ? (
          <div className="space-y-4">
            {isPrivacyMasked ? (
              <div className="flex items-center gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3 py-2 text-xs text-[#D9480F]">
                <EyeOff className="h-3.5 w-3.5 shrink-0" />
                <span>{t.common.privacyModalNotice}</span>
              </div>
            ) : null}

            {/* Summary Strip */}
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
              <div className="qg-well rounded-xl p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
                  {t.imports.summaryTotal}
                </p>
                <p className="font-num mt-1 text-sm font-bold text-[#111317]">
                  {preview.total_rows}
                </p>
              </div>
              <div className="qg-well rounded-xl p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
                  {t.imports.summaryNew}
                </p>
                <p className="font-num mt-1 text-sm font-bold text-[#D9480F]">
                  {preview.ready_rows}
                </p>
              </div>
              <div className="qg-well rounded-xl p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
                  {t.imports.summaryDuplicates}
                </p>
                <p className="font-num mt-1 text-sm font-bold text-[#64748B]">
                  {preview.duplicate_rows}
                </p>
              </div>
              <div className="qg-well rounded-xl p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
                  {t.imports.summaryInflow}
                </p>
                <div className="mt-1 text-sm font-bold text-[#D9480F]">
                  <MoneyAmount cents={preview.total_inflow_cents} currency={activeCurrency} />
                </div>
              </div>
              <div className="qg-well rounded-xl p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
                  {t.imports.summaryOutflow}
                </p>
                <div className="mt-1 text-sm font-bold text-[#111317]">
                  <MoneyAmount cents={preview.total_outflow_cents} currency={activeCurrency} />
                </div>
              </div>
            </div>

            {preview.ready_rows === 0 ? (
              <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t.imports.allDuplicatesNotice}</span>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-num font-medium text-[#64748B]">
                  {t.imports.selectedCountSummary(
                    selectedRowsForCommit.length,
                    preview.ready_rows,
                  )}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleSelectAllReady}
                    className="rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#111317] hover:bg-[#F9FAFC]"
                  >
                    {t.imports.selectAllReadyCta}
                  </button>
                  <button
                    type="button"
                    onClick={handleClearSelection}
                    className="rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1 text-[11px] font-medium text-[#64748B] hover:bg-[#F9FAFC]"
                  >
                    {t.imports.clearSelectionCta}
                  </button>
                </div>
              </div>
            )}

            {/* Preview Rows Table */}
            <div className="max-h-[320px] overflow-auto rounded-xl border border-[#E2E8F0] bg-white">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10 border-b border-[#E2E8F0] bg-[#F9FAFC] text-[11px] font-semibold text-[#64748B]">
                  <tr>
                    <th className="w-10 px-3 py-2.5 text-center">{t.imports.colSelect}</th>
                    <th className="px-3 py-2.5">{t.imports.colDate}</th>
                    <th className="px-3 py-2.5">{t.imports.colDescription}</th>
                    <th className="px-3 py-2.5 text-right">{t.imports.colAmount}</th>
                    <th className="px-3 py-2.5 text-right">{t.imports.colStatus}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F5F9]">
                  {preview.rows.map((row, idx) => {
                    const checked =
                      !row.is_duplicate && selectedFingerprints.has(row.external_fingerprint);
                    return (
                      <tr
                        key={`${row.external_fingerprint}-${idx}`}
                        className={
                          row.is_duplicate
                            ? 'bg-[#F9FAFC]/70 text-[#94A3B8]'
                            : 'hover:bg-[#FFF8F3]/60'
                        }
                      >
                        <td className="px-3 py-2.5 text-center">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={row.is_duplicate}
                            onChange={() => toggleRowSelection(row.external_fingerprint)}
                            aria-label={`${row.description} ${row.effective_date}`}
                            className="h-4 w-4 rounded border-[#CBD5E1] accent-[#FF5500] disabled:cursor-not-allowed disabled:opacity-40"
                          />
                        </td>
                        <td className="font-num whitespace-nowrap px-3 py-2.5">
                          {formatDate(row.effective_date)}
                        </td>
                        <td className="max-w-[260px] truncate px-3 py-2.5 font-medium text-[#111317]">
                          {row.description}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-semibold">
                          <MoneyAmount
                            cents={row.amount_cents}
                            currency={activeCurrency}
                            showSign
                            colorize={!row.is_duplicate}
                          />
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right">
                          {row.is_duplicate ? (
                            <Badge tone="neutral">{t.imports.statusDuplicate}</Badge>
                          ) : (
                            <Badge tone="orange">{t.imports.statusNew}</Badge>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Counter Accounts Footer Info */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] px-3.5 py-2 text-[11px] text-[#64748B]">
              <span>
                {t.imports.counterAccountsSummary(
                  selectedIncomeAccount?.name ?? '—',
                  selectedExpenseAccount?.name ?? '—',
                )}
              </span>
              <VisibilityBadge visibility={visibility} />
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-[#E2E8F0] pt-4">
              <button
                type="button"
                disabled={committing}
                onClick={() => {
                  setErrorMsg(null);
                  setStep('upload');
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC] disabled:opacity-50"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>{t.imports.backToUploadCta}</span>
              </button>

              <button
                type="button"
                disabled={committing || selectedRowsForCommit.length === 0}
                onClick={() => void handleCommit()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <span>
                  {committing
                    ? t.imports.committingCta
                    : t.imports.commitCta(selectedRowsForCommit.length)}
                </span>
              </button>
            </div>
          </div>
        ) : null}

        {/* STEP 3: COMPLETE SUMMARY */}
        {step === 'complete' && commitResult ? (
          <div className="space-y-5">
            <div className="flex flex-col items-center rounded-2xl border border-[#FFD8BF] bg-[#FFF8F3] px-5 py-6 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#FFF0E6] text-[#FF5500]">
                <CheckCircle2 className="h-6 w-6" />
              </div>
              <h3 className="mt-3 font-display text-base font-bold text-[#111317]">
                {t.imports.completeTitle}
              </h3>
              <p className="mt-1 text-xs text-[#64748B]">
                {t.imports.completeSubtitle(commitResult.data.filename)}
              </p>
              {commitResult.replayed ? (
                <div className="mt-2.5">
                  <Badge tone="warm">{t.imports.replayedBadge}</Badge>
                </div>
              ) : null}
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="qg-well rounded-xl p-3.5">
                <p className="text-[11px] font-medium text-[#64748B]">
                  {t.imports.importedMetricLabel}
                </p>
                <p className="font-num mt-1 text-lg font-bold text-[#D9480F]">
                  {commitResult.data.imported_count}
                </p>
              </div>
              <div className="qg-well rounded-xl p-3.5">
                <p className="text-[11px] font-medium text-[#64748B]">
                  {t.imports.skippedMetricLabel}
                </p>
                <p className="font-num mt-1 text-lg font-bold text-[#64748B]">
                  {commitResult.data.skipped_duplicates_count}
                </p>
              </div>
              <div className="qg-well rounded-xl p-3.5">
                <p className="text-[11px] font-medium text-[#64748B]">
                  {t.imports.totalInflowMetricLabel}
                </p>
                <div className="mt-1 text-base font-bold text-[#D9480F]">
                  <MoneyAmount
                    cents={commitResult.data.total_inflow_cents}
                    currency={activeCurrency}
                  />
                </div>
              </div>
              <div className="qg-well rounded-xl p-3.5">
                <p className="text-[11px] font-medium text-[#64748B]">
                  {t.imports.totalOutflowMetricLabel}
                </p>
                <div className="mt-1 text-base font-bold text-[#111317]">
                  <MoneyAmount
                    cents={commitResult.data.total_outflow_cents}
                    currency={activeCurrency}
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-[#E2E8F0] pt-4">
              <button
                type="button"
                onClick={resetWizard}
                className="rounded-xl border border-[#FFD8BF] bg-white px-4 py-2 text-xs font-semibold text-[#D9480F] hover:bg-[#FFF0E6]"
              >
                {t.imports.importAnotherCta}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00]"
              >
                {t.common.done}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
