import { test as stock } from '@playwright/test';
import { test as turbo } from '../../../src/test';

export const test = process.env.LEVERS_PRESET === undefined ? stock : (turbo as unknown as typeof stock);
