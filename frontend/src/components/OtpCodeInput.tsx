import { useEffect, useRef, type ClipboardEvent, type KeyboardEvent } from 'react';
import { useI18n } from '../i18n/I18nContext';

export interface OtpCodeInputProps {
  value: string;
  onChange: (nextCode: string) => void;
  onComplete?: (fullCode: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  idPrefix?: string;
}

const DIGITS_COUNT = 6;

export function OtpCodeInput({
  value,
  onChange,
  onComplete,
  disabled = false,
  autoFocus = true,
  idPrefix = 'otp-digit',
}: OtpCodeInputProps) {
  const { t } = useI18n();
  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const cleanDigits = value.replace(/\D/g, '').slice(0, DIGITS_COUNT);

  useEffect(() => {
    if (!autoFocus || disabled) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      const targetIdx = Math.min(cleanDigits.length, DIGITS_COUNT - 1);
      inputRefs.current[targetIdx]?.focus();
    });
    return () => cancelAnimationFrame(frame);
    // Intentionally auto-focus on mount / toggle of autoFocus only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus]);

  const emitChange = (nextRaw: string) => {
    const normalized = nextRaw.replace(/\D/g, '').slice(0, DIGITS_COUNT);
    onChange(normalized);
    if (normalized.length === DIGITS_COUNT && onComplete) {
      onComplete(normalized);
    }
  };

  const handleDigitChange = (index: number, raw: string) => {
    const onlyDigits = raw.replace(/\D/g, '');
    if (onlyDigits.length === 0) {
      const arr = Array.from({ length: DIGITS_COUNT }, (_, i) => cleanDigits[i] ?? '');
      arr[index] = '';
      emitChange(arr.join(''));
      return;
    }

    // Handle multi-character input (mobile SMS/OTP autofill or fast typing)
    if (onlyDigits.length > 1) {
      const pasted = onlyDigits.slice(0, DIGITS_COUNT);
      emitChange(pasted);
      const focusIdx = Math.min(pasted.length, DIGITS_COUNT - 1);
      inputRefs.current[focusIdx]?.focus();
      return;
    }

    const arr = Array.from({ length: DIGITS_COUNT }, (_, i) => cleanDigits[i] ?? '');
    arr[index] = onlyDigits[0] ?? '';
    const joined = arr.join('');
    emitChange(joined);

    if (index < DIGITS_COUNT - 1) {
      inputRefs.current[index + 1]?.focus();
    }
  };

  const handleKeyDown = (index: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      const currentChar = cleanDigits[index] ?? '';
      if (currentChar) {
        e.preventDefault();
        const arr = Array.from({ length: DIGITS_COUNT }, (_, i) => cleanDigits[i] ?? '');
        arr[index] = '';
        emitChange(arr.join(''));
      } else if (index > 0) {
        e.preventDefault();
        const arr = Array.from({ length: DIGITS_COUNT }, (_, i) => cleanDigits[i] ?? '');
        arr[index - 1] = '';
        emitChange(arr.join(''));
        inputRefs.current[index - 1]?.focus();
      }
      return;
    }

    if (e.key === 'ArrowLeft' && index > 0) {
      e.preventDefault();
      inputRefs.current[index - 1]?.focus();
      return;
    }

    if (e.key === 'ArrowRight' && index < DIGITS_COUNT - 1) {
      e.preventDefault();
      inputRefs.current[index + 1]?.focus();
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pastedText = e.clipboardData.getData('text');
    const digits = pastedText.replace(/\D/g, '').slice(0, DIGITS_COUNT);
    if (digits.length === 0) {
      return;
    }
    e.preventDefault();
    emitChange(digits);
    const focusIdx = Math.min(digits.length, DIGITS_COUNT - 1);
    inputRefs.current[focusIdx]?.focus();
  };

  return (
    <div
      role="group"
      aria-label={t.iam.otpGroupAria}
      className="grid grid-cols-6 gap-2"
    >
      {Array.from({ length: DIGITS_COUNT }, (_, idx) => {
        const digit = cleanDigits[idx] ?? '';
        return (
          <input
            key={idx}
            id={`${idPrefix}-${idx}`}
            ref={(el) => {
              inputRefs.current[idx] = el;
            }}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete={idx === 0 ? 'one-time-code' : 'off'}
            maxLength={DIGITS_COUNT}
            disabled={disabled}
            value={digit}
            aria-label={t.iam.otpDigitAria(idx + 1, DIGITS_COUNT)}
            onChange={(e) => handleDigitChange(idx, e.target.value)}
            onKeyDown={(e) => handleKeyDown(idx, e)}
            onPaste={handlePaste}
            onFocus={(e) => e.currentTarget.select()}
            className="qg-input font-num h-12 w-full rounded-xl text-center text-lg font-bold tracking-tight focus:border-[#FF5500] disabled:opacity-50"
          />
        );
      })}
    </div>
  );
}
