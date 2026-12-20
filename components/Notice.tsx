"use client";
import type { ReactNode } from "react";
import { Logo } from "./Logo";

/**
 * A screen with one message: a card in the middle. `logo`: the app's name above it, for people
 * who arrived from a link and may not know where they are. `lead`: something above the title
 * (who is waiting in a call).
 */
export function Notice({ title, body, children, tone = "plain", icon, logo = false, lead }: { title: string; body?: ReactNode; children?: ReactNode; tone?: "plain" | "warn"; icon?: ReactNode; logo?: boolean; lead?: ReactNode }) {
  return (
    <main className="screen center">
      {logo && (
        <div className="notice-logo">
          <Logo small />
        </div>
      )}
      <div className={`card notice ${tone}`}>
        {lead}
        {icon && (
          <div className="notice-icon" aria-hidden="true">
            {icon}
          </div>
        )}
        <h1>{title}</h1>
        {body && <div className="muted body">{body}</div>}
        {children && <div className="actions">{children}</div>}
      </div>
    </main>
  );
}
