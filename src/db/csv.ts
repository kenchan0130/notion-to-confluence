import { stringify } from "csv-stringify/sync";

/**
 * RFC 4180 CSV via csv-stringify. The library quotes fields containing the
 * delimiter, a quote or the record delimiter ("\r\n"); a lone "\n" or "\r" is
 * not the record delimiter, so it is matched explicitly, as are fields with
 * leading/trailing whitespace, so the importer keeps them as-is.
 */
export function toCsv(header: string[], rows: string[][]): string {
  return stringify([header, ...rows], { record_delimiter: "windows", quoted_match: [/[\r\n]/, /^\s|\s$/] });
}
