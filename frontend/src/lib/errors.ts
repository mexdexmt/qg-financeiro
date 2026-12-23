import { translateApiError } from '../i18n/formatters';
import { ptBR } from '../i18n/locales/pt-BR';

export function formatApiError(err: unknown): string {
  return translateApiError(err, ptBR);
}
