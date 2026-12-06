/**
 * Shared localization and formatting helpers for currency, dates, numbers, and Thai Tax IDs.
 */
export function useFormatters() {
  function formatMoney(
    value: number | string | null | undefined,
    currency = 'THB',
  ): string {
    if (value === null || value === undefined || value === '') return '-';
    const num = typeof value === 'string' ? Number(value) : value;
    if (!Number.isFinite(num)) return '-';

    const formatted = new Intl.NumberFormat('th-TH', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(num);

    return currency ? `${formatted} ${currency}` : formatted;
  }

  function formatDate(
    isoDate: string | Date | null | undefined,
    style: 'iso' | 'th-TH' = 'iso',
  ): string {
    if (!isoDate) return '-';

    if (typeof isoDate === 'string') {
      const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
      if (match) {
        if (style === 'iso') {
          return `${match[1]}-${match[2]}-${match[3]}`;
        }
        const localDate = new Date(
          Number(match[1]),
          Number(match[2]) - 1,
          Number(match[3]),
        );
        return new Intl.DateTimeFormat('th-TH', {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
        }).format(localDate);
      }
    }

    const date = isoDate instanceof Date ? isoDate : new Date(isoDate);
    if (Number.isNaN(date.getTime())) return '-';

    if (style === 'iso') {
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const day = String(date.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }

    return new Intl.DateTimeFormat('th-TH', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(date);
  }

  function formatNumber(
    value: number | string | null | undefined,
    maximumFractionDigits = 2,
  ): string {
    if (value === null || value === undefined || value === '') return '-';
    const num = typeof value === 'string' ? Number(value) : value;
    if (!Number.isFinite(num)) return '-';

    return new Intl.NumberFormat('th-TH', {
      maximumFractionDigits,
    }).format(num);
  }

  function formatTaxId(value: string | null | undefined): string {
    if (!value) return '-';
    const digits = value.replace(/\D/g, '');
    if (digits.length === 13) {
      return `${digits.slice(0, 1)}-${digits.slice(1, 5)}-${digits.slice(5, 10)}-${digits.slice(10, 12)}-${digits.slice(12, 13)}`;
    }
    return value.trim() || '-';
  }

  return {
    formatMoney,
    formatDate,
    formatNumber,
    formatTaxId,
  };
}
