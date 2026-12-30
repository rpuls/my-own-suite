import type { ReactNode } from 'react';

import { Mark } from './ui';

// The frame every screen outside Suite Manager shares: sign-in, owner setup,
// the terms and the handover. One brand block and one stage, so the next gate
// cannot arrive with its own copy of the header.
export function AuthStage({ children, className, firstRun = false }: { children: ReactNode; className?: string; firstRun?: boolean }) {
  return (
    <main className="suite-app">
      <section className={firstRun ? 'mos-shell suite-auth-layout suite-first-run' : 'mos-shell suite-auth-layout'}>
        <div className={className ? `suite-auth-stage ${className}` : 'suite-auth-stage'}>
          <div className="suite-auth-brand">
            <Mark className="suite-auth-mark" />
            <span className="mos-eyebrow">My Own Suite</span>
          </div>
          {children}
        </div>
      </section>
    </main>
  );
}
