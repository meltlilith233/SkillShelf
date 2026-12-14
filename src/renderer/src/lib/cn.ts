import clsx, { type ClassValue } from 'clsx';

/** Small wrapper around clsx so components can share one import. */
export function cn(...inputs: ClassValue[]): string {
  return clsx(inputs);
}
