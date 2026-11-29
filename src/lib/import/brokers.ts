import { BOSSA } from './bossa';
import type { Broker } from './types';
import { XTB } from './xtb';

/** Brokers whose files can be imported. */
export const BROKERS: Broker[] = [XTB, BOSSA];
