import { strFromU8 } from 'fflate';

import { fromISODate, toISODate } from '../date';
import { sumExact } from '../number';
import { SpreadsheetError } from '../xlsx';
import type {
  Broker,
  ImportedCashOperation,
  ImportedDividend,
  ImportedTrade,
  ImportFile,
} from './types';

/**
 * The financial history of a bossa.pl account (`financeHistory.csv`):
 *
 *   Data;Rachunek;Waluta;Tytuł operacji;Wartość
 *   10.06.2026;IKZE 649241;PLN;Rozliczenie transakcji kupna: PZU (PLPZU0000011) PZU 20.000000 x 64.120000 PLN nr 000000000174;-1287,40
 *
 * Every row is a movement of cash. Trades are read from their settlement
 * ("Rozliczenie transakcji kupna/sprzedaży"): the title gives the quantity
 * and the price, the amount includes the commission.
 */

const HEADER = ['data', 'rachunek', 'waluta', 'tytul operacji', 'wartosc'];

/** Windows-1250 (older Polish exports), bytes 0x80–0xFF. */
const CP1250 =
  '€�‚�„…†‡�‰Š‹ŚŤŽŹ�‘’“”•–—�™š›śťžź' +
  ' ˇ˘Ł¤Ą¦§¨©Ş«¬­®Ż°±˛ł´µ¶·¸ąş»Ľ˝ľż' +
  'ŔÁÂĂÄĹĆÇČÉĘËĚÍÎĎĐŃŇÓÔŐÖ×ŘŮÚŰÜÝŢß' +
  'ŕáâăäĺćçčéęëěíîďđńňóôőö÷řůúűüýţ˙';

function isUtf8(bytes: Uint8Array): boolean {
  for (let index = 0; index < bytes.length; ) {
    const byte = bytes[index];
    const length = byte < 0x80 ? 1 : byte >> 5 === 6 ? 2 : byte >> 4 === 14 ? 3 : byte >> 3 === 30 ? 4 : 0;
    if (length === 0) return false;
    for (let next = 1; next < length; next++) {
      if (bytes[index + next] >> 6 !== 2) return false;
    }
    index += length;
  }
  return true;
}

/** UTF-8 (with or without BOM), else Windows-1250. */
export function decodeText(bytes: Uint8Array): string {
  if (isUtf8(bytes)) return strFromU8(bytes).replace(/^﻿/, '');
  let text = '';
  for (const byte of bytes) text += byte < 0x80 ? String.fromCharCode(byte) : CP1250[byte - 0x80];
  return text;
}

/** Lowercase without Polish letters: `Tytuł operacji` → `tytul operacji`. */
function normalize(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

/** An exact decimal: `-1287,40` → digits −128740, 2 places. */
type Decimal = { digits: bigint; places: number };

function decimal(text: string): Decimal | null {
  const cleaned = text.replace(/[\s ]/g, '').replace(',', '.');
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(cleaned);
  if (!match) return null;
  const [, sign, integer, fraction = ''] = match;
  const digits = BigInt(integer + fraction);
  return { digits: sign ? -digits : digits, places: fraction.length };
}

function scaled(value: Decimal, places: number): bigint {
  return value.digits * BigInt(10) ** BigInt(places - value.places);
}

function subtract(a: Decimal, b: Decimal): Decimal {
  const places = Math.max(a.places, b.places);
  return { digits: scaled(a, places) - scaled(b, places), places };
}

function multiply(a: Decimal, b: Decimal): Decimal {
  return { digits: a.digits * b.digits, places: a.places + b.places };
}

function absolute(value: Decimal): Decimal {
  return value.digits < BigInt(0) ? { ...value, digits: -value.digits } : value;
}

/** The exact value as a number (through its decimal text, so nothing is lost). */
function toNumber(value: Decimal): number {
  const negative = value.digits < BigInt(0);
  const text = (negative ? -value.digits : value.digits).toString().padStart(value.places + 1, '0');
  const whole = text.slice(0, text.length - value.places);
  const fraction = text.slice(text.length - value.places);
  return Number(`${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`);
}

/** `10.06.2026` → noon of that day (local), so the date never shifts. */
function parseDay(text: string): number | null {
  const match = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(text.trim());
  if (!match) return null;
  const iso = `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
  const day = fromISODate(iso);
  if (toISODate(day) !== iso) return null;
  return day.getTime() + 12 * 60 * 60 * 1000;
}

/** Market data suffix for an ISIN country, for instruments quoted in euro. */
const EURO_MARKETS: Record<string, string> = {
  DE: '.DE',
  FR: '.PA',
  NL: '.AS',
  BE: '.BR',
  PT: '.LS',
  IT: '.MI',
  ES: '.MC',
  AT: '.VI',
  FI: '.HE',
};

/**
 * Market data symbol of a bossa ticker. GPW (in złoty) is `.WA`; foreign
 * markets go by the currency (and for the euro, by the country of the ISIN).
 */
export function mapBossaTicker(ticker: string, currency: string, isin: string | null): string | null {
  const base = ticker.trim().toUpperCase();
  if (!/^[A-Z0-9.\-]+$/.test(base)) return null;
  switch (currency) {
    case 'PLN':
      return `${base}.WA`;
    case 'USD':
      return base.replace(/\./g, '-');
    case 'GBP':
      return `${base}.L`;
    case 'CHF':
      return `${base}.SW`;
    case 'EUR':
      return `${base}${EURO_MARKETS[isin?.slice(0, 2) ?? ''] ?? '.DE'}`;
    default:
      return null;
  }
}

const TRADE =
  /^rozliczenie transakcji (kupna|sprzeda[zż]y)\s*:\s*(.+?)\s*\(([A-Z]{2}[A-Z0-9]{9}\d)\)\s*(\S+)\s+([\d.,]+)\s*x\s*([\d.,]+)\s+([A-Z]{3})(?:\s+nr\s+(\S+))?/i;

type Row = { line: number; time: number; currency: string; title: string; amount: Decimal };

/** How a cash row that is not a trade or a dividend counts for the cash of the portfolio. */
function cashType(title: string, amount: number): ImportedCashOperation['type'] {
  const lower = normalize(title);
  if (/odsetk/.test(lower)) return /podat/.test(lower) || amount < 0 ? 'tax' : 'interest';
  if (/przelew|wplat|wyplat/.test(lower)) return amount > 0 ? 'deposit' : 'withdrawal';
  if (/podat/.test(lower)) return amount < 0 ? 'tax' : 'income';
  return amount > 0 ? 'income' : 'fee';
}

export function parseBossaFile(bytes: Uint8Array): ImportFile {
  const lines = decodeText(bytes).split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => line.trim() !== '');
  const header = (lines[headerIndex] ?? '').split(';').map(normalize);
  if (HEADER.some((name, index) => header[index] !== name)) {
    throw new SpreadsheetError(
      'To nie wygląda na historię finansową z bossa.pl. Wyeksportuj ją jako plik CSV.'
    );
  }

  const rows: Row[] = [];
  const accounts = new Set<string>();
  for (let index = headerIndex + 1; index < lines.length; index++) {
    if (lines[index].trim() === '') continue;
    const cells = lines[index].split(';');
    const time = parseDay(cells[0] ?? '');
    const amount = decimal(cells[4] ?? '');
    const currency = (cells[2] ?? '').trim().toUpperCase();
    const title = (cells[3] ?? '').trim();
    if (time == null || !amount || !/^[A-Z]{3}$/.test(currency) || !title) continue;
    accounts.add((cells[1] ?? '').trim());
    rows.push({ line: index + 1, time, currency, title, amount });
  }
  if (accounts.size > 1) {
    throw new SpreadsheetError(
      'W pliku są operacje kilku rachunków. Wyeksportuj historię jednego rachunku.'
    );
  }

  // The account currency: the one most rows are in.
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.currency, (counts.get(row.currency) ?? 0) + 1);
  const accountCurrency = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  const trades: ImportedTrade[] = [];
  const unsupported = new Set<string>();
  /** Ticker or name → symbol, for dividends (their title names the company). */
  const known = new Map<string, { symbol: string; name: string; ticker: string }>();
  const otherRows: Row[] = [];

  for (const row of rows) {
    const match = TRADE.exec(row.title);
    if (!match) {
      otherRows.push(row);
      continue;
    }
    const [, kind, name, isin, ticker, quantityText, priceText, priceCurrency, number] = match;
    const currency = priceCurrency.toUpperCase();
    const symbol = mapBossaTicker(ticker, currency, isin);
    const quantity = decimal(quantityText);
    const price = decimal(priceText);
    if (!symbol || !quantity || !price) {
      unsupported.add(ticker);
      continue;
    }
    const side = normalize(kind) === 'kupna' ? 'buy' : 'sell';
    const paid = absolute(row.amount);
    const value = multiply(quantity, price);

    // The settlement amount is the value with the commission: paid more for
    // a purchase, got less for a sale. In another currency than the price,
    // it gives the rate (with the commission in it).
    let fee: Decimal = { digits: BigInt(0), places: 0 };
    let fxRate: number | null = null;
    if (row.currency === currency) {
      const difference = side === 'buy' ? subtract(paid, value) : subtract(value, paid);
      if (difference.digits > BigInt(0)) fee = difference;
    } else if (value.digits > BigInt(0)) {
      fxRate = toNumber(paid) / toNumber(value);
    }

    known.set(ticker.toUpperCase(), { symbol, name, ticker });
    known.set(normalize(name), { symbol, name, ticker });
    trades.push({
      externalId: number ? `${side}:${number}` : `${side}:${toISODate(new Date(row.time))}:${row.line}`,
      brokerTicker: ticker,
      symbol,
      name,
      type: 'EQUITY',
      currency,
      side,
      quantity: toNumber(quantity),
      price: toNumber(price),
      fee: toNumber(fee),
      feeCurrency: null,
      time: row.time,
      fxRate,
    });
  }

  // An order settled in several parts has the same number: count the repeats.
  const used = new Map<string, number>();
  for (const trade of trades) {
    const count = used.get(trade.externalId) ?? 0;
    used.set(trade.externalId, count + 1);
    if (count > 0) trade.externalId = `${trade.externalId}:${count + 1}`;
  }

  // Dividends ("Wypłata dywidendy PZU") and their tax, per company and day.
  type Payment = { ticker: string; symbol: string; name: string; time: number; currency: string; gross: number[]; tax: number[] };
  const payments = new Map<string, Payment>();
  const cashOperations: ImportedCashOperation[] = [];
  for (const row of otherRows) {
    const lower = normalize(row.title);
    const amount = toNumber(row.amount);
    const dividend = /dywidend/.exec(lower);
    if (dividend) {
      const subject = row.title.slice(dividend.index + 'dywidend'.length).replace(/^\S*\s*/, '').trim();
      const target =
        known.get(subject.toUpperCase()) ??
        known.get(normalize(subject)) ??
        (() => {
          const symbol = mapBossaTicker(subject, row.currency, null);
          return symbol ? { symbol, name: subject, ticker: subject } : undefined;
        })();
      if (target && amount !== 0) {
        const key = `${target.symbol}|${toISODate(new Date(row.time))}|${row.currency}`;
        const payment = payments.get(key) ?? {
          ticker: target.ticker,
          symbol: target.symbol,
          name: target.name,
          time: row.time,
          currency: row.currency,
          gross: [],
          tax: [],
        };
        if (/podat/.test(lower) || amount < 0) payment.tax.push(Math.abs(amount));
        else payment.gross.push(amount);
        payments.set(key, payment);
        continue;
      }
      if (subject) unsupported.add(subject);
    }

    // Other cash: only in the account currency (the portfolio keeps one).
    if (row.currency !== accountCurrency || amount === 0) continue;
    const type = cashType(row.title, amount);
    cashOperations.push({
      externalId: `cash:${toISODate(new Date(row.time))}:${type}:${toNumber(absolute(row.amount))}:${row.title}`,
      type,
      amount: Math.abs(amount),
      time: row.time,
      note: type === 'deposit' || type === 'withdrawal' ? null : row.title,
    });
  }

  // Equal operations on one day (two equal deposits): count the repeats.
  const usedCash = new Map<string, number>();
  for (const operation of cashOperations) {
    const count = usedCash.get(operation.externalId) ?? 0;
    usedCash.set(operation.externalId, count + 1);
    if (count > 0) operation.externalId = `${operation.externalId}:${count + 1}`;
  }

  const dividends: ImportedDividend[] = [];
  for (const [key, payment] of payments) {
    if (payment.gross.length === 0) continue;
    dividends.push({
      externalId: `div:${key}`,
      brokerTicker: payment.ticker,
      symbol: payment.symbol,
      name: payment.name,
      time: payment.time,
      gross: sumExact(payment.gross),
      tax: payment.tax.length > 0 ? sumExact(payment.tax) : 0,
      currency: payment.currency,
      perShare: null,
    });
  }

  return {
    accountCurrency,
    trades: trades.sort((a, b) => a.time - b.time),
    dividends: dividends.sort((a, b) => a.time - b.time),
    cashOperations: cashOperations.sort((a, b) => a.time - b.time),
    unsupportedTickers: [...unsupported].sort(),
  };
}

export const BOSSA: Broker = {
  id: 'bossa',
  name: 'Bossa',
  domain: 'bossa.pl',
  exportHint:
    'W serwisie bossa.pl otwórz historię finansową rachunku, wybierz cały okres i wyeksportuj ją do pliku CSV.',
  mimeTypes: [
    'text/csv',
    'text/comma-separated-values',
    'text/plain',
    'public.comma-separated-values-text',
    'application/octet-stream',
  ],
  parse: (bytes) => parseBossaFile(bytes),
};
