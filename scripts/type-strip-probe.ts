// This syntax must be stripped before Node can execute the probe.
const answer: number = 42;
if (answer !== 42) throw new Error('TypeScript probe failed');
