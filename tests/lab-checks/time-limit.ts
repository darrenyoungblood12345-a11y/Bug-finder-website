/**
 * The speed limits of tests that guard against a scan or a pattern whose time is out of
 * proportion to its input: seconds or minutes where the fixed code takes a fraction of a second.
 *
 * The numbers in those tests are what the work may take on a machine with idle cores. The whole
 * suite runs its files side by side on every core, and on a small machine the same work then
 * takes several times as long: one of these tests takes about 0.4 s by itself on a fast machine,
 * and was measured at 1.53 s in a full run on a small one, against a limit of 1.5 s. A limit that
 * is missed by 30 ms now and then tells nothing about the code.
 *
 * So every such limit is widened by one factor here. A regression of the kind these tests are for
 * is still far beyond it.
 */
export const LOADED_MACHINE_FACTOR = 3;

/** The limit for work that may take `idleMs` on an idle machine. */
export const withinMs = (idleMs: number): number => idleMs * LOADED_MACHINE_FACTOR;
