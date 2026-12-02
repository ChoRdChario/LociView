import type { BrowserContext } from '@playwright/test';

/** Observe actual document enforcement across pages/reloads, without changing policy. */
export async function watchCandidatePolicy(context: BrowserContext, violations: string[] = []): Promise<string[]> {
  await context.exposeBinding('__recordCandidateViolation', (_source, value: string) => violations.push(value));
  await context.addInitScript(() => document.addEventListener('securitypolicyviolation', event => {
    void (window as any).__recordCandidateViolation(`${event.effectiveDirective}: ${event.blockedURI} at ${event.sourceFile}`);
  }));
  return violations;
}
