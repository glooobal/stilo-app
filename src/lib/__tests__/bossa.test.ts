import { strToU8 } from 'fflate';

import { toISODate } from '../date';
import { decodeText, mapBossaTicker, parseBossaFile } from '../import/bossa';
import { SpreadsheetError } from '../xlsx';

const HEADER = 'Data;Rachunek;Waluta;Tytuł operacji;Wartość';

function file(rows: string[], { bom = true } = {}): Uint8Array {
  return strToU8(`${bom ? '﻿' : ''}${[HEADER, ...rows].join('\r\n')}\r\n`);
}

const day = (time: number) => toISODate(new Date(time));

const SAMPLE = [
  '09.06.2026;IKZE 123456;PLN;Przelew do DM BOŚ;2100,00',
  '10.06.2026;IKZE 123456;PLN;Rozliczenie transakcji kupna: PZU (PLPZU0000011) PZU 20.000000 x 64.120000 PLN nr 000000000174;-1287,40',
  '10.06.2026;IKZE 123456;PLN;Rozliczenie transakcji kupna: PZU (PLPZU0000011) PZU 12.000000 x 63.720000 PLN nr 000000000806;-769,64',
  '30.06.2026;IKZE 123456;PLN;Przelew do DM BOŚ;3000,00',
  '30.06.2026;IKZE 123456;PLN;Przelew do DM BOŚ;3000,00',
  '01.07.2026;IKZE 123456;PLN;Rozliczenie transakcji kupna: PZU (PLPZU0000011) PZU 61.000000 x 65.860000 PLN nr 000000004744;-4032,73',
  '08.10.2026;IKZE 123456;PLN;Wypłata dywidendy PZU;480,00',
];

describe('parseBossaFile', () => {
  it('reads purchases with the commission from the settled amount', () => {
    const result = parseBossaFile(file(SAMPLE));
    expect(result.accountCurrency).toBe('PLN');
    expect(result.unsupportedTickers).toEqual([]);
    expect(result.trades.map((trade) => ({ ...trade, time: day(trade.time) }))).toEqual([
      {
        externalId: 'buy:000000000174',
        brokerTicker: 'PZU',
        symbol: 'PZU.WA',
        name: 'PZU',
        type: 'EQUITY',
        currency: 'PLN',
        side: 'buy',
        quantity: 20,
        price: 64.12,
        fee: 5,
        feeCurrency: null,
        time: '2026-06-10',
        fxRate: null,
      },
      { ...result.trades[1], externalId: 'buy:000000000806', quantity: 12, price: 63.72, fee: 5, time: '2026-06-10' },
      // 61 × 65,86 = 4017,46; paid 4032,73 → exactly 15,27 commission.
      { ...result.trades[2], externalId: 'buy:000000004744', quantity: 61, price: 65.86, fee: 15.27, time: '2026-07-01' },
    ]);
  });

  it('reads dividends of known companies and the other cash operations', () => {
    const result = parseBossaFile(file(SAMPLE));
    expect(result.dividends).toHaveLength(1);
    expect(result.dividends[0]).toMatchObject({
      brokerTicker: 'PZU',
      symbol: 'PZU.WA',
      gross: 480,
      tax: 0,
      currency: 'PLN',
      perShare: null,
    });
    expect(day(result.dividends[0].time)).toBe('2026-10-08');
    expect(result.cashOperations.map(({ type, amount, time, note }) => [type, amount, day(time), note])).toEqual([
      ['deposit', 2100, '2026-06-09', null],
      ['deposit', 3000, '2026-06-30', null],
      ['deposit', 3000, '2026-06-30', null],
    ]);
    // Two equal deposits on one day stay two operations.
    const ids = result.cashOperations.map((operation) => operation.externalId);
    expect(new Set(ids).size).toBe(3);
  });

  it('gives the same ids when the file is imported again', () => {
    const first = parseBossaFile(file(SAMPLE));
    const second = parseBossaFile(file(SAMPLE));
    expect(second.trades.map((trade) => trade.externalId)).toEqual(first.trades.map((trade) => trade.externalId));
    expect(second.cashOperations.map((item) => item.externalId)).toEqual(
      first.cashOperations.map((item) => item.externalId)
    );
  });

  it('reads sales, dividend tax, interest and withdrawals', () => {
    const result = parseBossaFile(
      file([
        '02.03.2026;KONTO 1;PLN;Rozliczenie transakcji sprzedaży: ORLEN (PLPKN0000018) PKN 10.000000 x 70.500000 PLN nr 42;700,50',
        '05.03.2026;KONTO 1;PLN;Wypłata dywidendy ORLEN;100,00',
        '05.03.2026;KONTO 1;PLN;Podatek od dywidendy ORLEN;-19,00',
        '31.03.2026;KONTO 1;PLN;Odsetki od wolnych środków;1,23',
        '01.04.2026;KONTO 1;PLN;Przelew z rachunku;-500,00',
        '02.04.2026;KONTO 1;PLN;Opłata za przechowywanie;-10,00',
      ])
    );
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]).toMatchObject({ side: 'sell', symbol: 'PKN.WA', quantity: 10, price: 70.5, fee: 4.5 });
    expect(result.dividends).toHaveLength(1);
    expect(result.dividends[0]).toMatchObject({ symbol: 'PKN.WA', brokerTicker: 'PKN', gross: 100, tax: 19 });
    expect(result.cashOperations.map(({ type, amount, note }) => [type, amount, note])).toEqual([
      ['interest', 1.23, 'Odsetki od wolnych środków'],
      ['withdrawal', 500, null],
      ['fee', 10, 'Opłata za przechowywanie'],
    ]);
  });

  it('maps foreign markets and leaves a commission-free rate for trades settled in złoty', () => {
    const result = parseBossaFile(
      file([
        '02.03.2026;KONTO 1;PLN;Rozliczenie transakcji kupna: APPLE (US0378331005) AAPL 2.000000 x 200.000000 USD nr 7;-1600,00',
        '03.03.2026;KONTO 1;PLN;Przelew do DM BOŚ;100,00',
      ])
    );
    expect(result.trades[0]).toMatchObject({ symbol: 'AAPL', currency: 'USD', fee: 0, fxRate: 4 });
  });

  it('reads Windows-1250 files', () => {
    const text = `${HEADER}\r\n09.06.2026;IKE 1;PLN;Przelew do DM BOŚ;10,00\r\n`;
    const bytes = new Uint8Array(
      [...text].map((char) => ({ ł: 0xb3, Ś: 0x8c, ś: 0x9c, ć: 0xe6 })[char as 'ł'] ?? char.charCodeAt(0))
    );
    expect(decodeText(bytes)).toBe(text);
    expect(parseBossaFile(bytes).cashOperations).toHaveLength(1);
  });

  it('rejects other files and several accounts at once', () => {
    expect(() => parseBossaFile(strToU8('a;b;c\n1;2;3'))).toThrow(SpreadsheetError);
    expect(() =>
      parseBossaFile(
        file(['09.06.2026;IKE 1;PLN;Przelew do DM BOŚ;10,00', '09.06.2026;IKZE 2;PLN;Przelew do DM BOŚ;10,00'], {
          bom: false,
        })
      )
    ).toThrow(SpreadsheetError);
  });
});

describe('mapBossaTicker', () => {
  it('maps GPW and foreign markets', () => {
    expect(mapBossaTicker('PZU', 'PLN', 'PLPZU0000011')).toBe('PZU.WA');
    expect(mapBossaTicker('BRK.B', 'USD', null)).toBe('BRK-B');
    expect(mapBossaTicker('SAP', 'EUR', 'DE0007164600')).toBe('SAP.DE');
    expect(mapBossaTicker('MC', 'EUR', 'FR0000121014')).toBe('MC.PA');
    expect(mapBossaTicker('VUSA', 'GBP', null)).toBe('VUSA.L');
    expect(mapBossaTicker('X', 'JPY', null)).toBeNull();
  });
});
