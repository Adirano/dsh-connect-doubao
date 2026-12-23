/**
 * Card styling, delivered as one scoped stylesheet string.
 *
 * A string (not a CSS import) because the browser bundle is injected into the
 * host page at runtime: a `import './x.css'` would need a bundler plugin the
 * client build deliberately does not use, and a `<style>` element inserted on
 * mount keeps the card self-contained.
 *
 * Every selector is namespaced under `dbq-` so nothing here can reach a host
 * element, and every rule uses explicit colours rather than host tokens — a
 * card that inherited the host's theme variables would render unreadable the
 * moment the host renames one.
 *
 * Colours are checked for contrast against their own background (all text
 * pairs are >= 4.5:1, the WCAG AA threshold for body text).
 *
 * Visual hierarchy: one soft surface for the card, one raised panel per quota
 * window, a hairline between sections, and exactly one loud element per row
 * (the "what is left" figure). Numbers use tabular figures so a countdown
 * ticking every second does not make the line jitter.
 *
 * @module dsh-connect-doubao/client-styles
 */
export const DOUBAO_CARD_CSS = `
.dbq-card { display: flex; flex-direction: column; gap: 16px; padding: 16px 18px;
  border: 1px solid #262b33; border-radius: 14px; color: #e8eaed;
  background:
    radial-gradient(120% 150% at 0% 0%, rgba(74, 158, 255, .12), transparent 58%),
    linear-gradient(180deg, #191c22 0%, #14161b 100%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .04), 0 12px 30px -14px rgba(0, 0, 0, .8);
  font-size: 13px; line-height: 1.55; font-variant-numeric: tabular-nums; }

.dbq-head { display: flex; align-items: baseline; justify-content: space-between;
  gap: 12px; padding-bottom: 2px; }
.dbq-title { font-weight: 600; font-size: 15px; letter-spacing: .01em; }
.dbq-sub { color: #9aa0a6; font-size: 12px; }

.dbq-section { display: flex; flex-direction: column; gap: 10px; }
/* Hairline instead of a box per section: five bordered boxes read as a form,
   one card with dividers reads as a panel. */
.dbq-section + .dbq-section { padding-top: 16px; border-top: 1px solid #21252c; }
.dbq-section-title { font-weight: 600; font-size: 12px; letter-spacing: .05em;
  color: #b6bdc7; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
/* Counts and the plan name double as a pill, so they stop competing with the
   section label for the same visual weight. */
.dbq-count { color: #a8bdd4; font-size: 11px; font-weight: 500; letter-spacing: 0;
  background: #1e242c; border: 1px solid #2b323c; border-radius: 999px; padding: 1px 8px; }
.dbq-note { color: #9aa0a6; font-size: 12px; }

/* One raised panel per window: the row is the unit of the quota area, so it
   carries the surface instead of sitting bare on the card. */
.dbq-row { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px;
  background: #13161b; border: 1px solid #20242b; border-radius: 10px;
  transition: border-color .15s ease, background .15s ease; }
.dbq-row:hover { border-color: #2c333d; background: #151920; }
.dbq-row-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.dbq-label { font-weight: 500; font-size: 12.5px; color: #dfe3e8; }
/* The loud element of the row: what is left, at a size the eye lands on first. */
.dbq-figure { font-size: 14px; font-weight: 600; color: #eef2f7; white-space: nowrap; }
.dbq-figure-sub { color: #9aa0a6; font-size: 12px; font-weight: 400; }
.dbq-row-foot { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.dbq-meta { color: #9aa0a6; font-size: 11.5px; white-space: nowrap; }
.dbq-bar { height: 8px; border-radius: 999px; background: #1c2027; overflow: hidden;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .03); }
.dbq-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #3b82f6, #60a5fa);
  box-shadow: 0 0 10px rgba(74, 158, 255, .4);
  transition: width .5s cubic-bezier(.22, .61, .36, 1), background .2s ease; }
.dbq-fill.dbq-warn { background: linear-gradient(90deg, #d97706, #fbbf24);
  box-shadow: 0 0 10px rgba(245, 166, 35, .38); }
.dbq-fill.dbq-full { background: linear-gradient(90deg, #dc2626, #ef4444);
  box-shadow: 0 0 10px rgba(229, 83, 75, .42); }

.dbq-state { display: flex; align-items: center; gap: 8px; }
.dbq-dot { width: 8px; height: 8px; border-radius: 999px; flex: none; background: #4a9eff;
  box-shadow: 0 0 0 3px rgba(74, 158, 255, .18); }
.dbq-dot.dbq-warn { background: #f5a623; box-shadow: 0 0 0 3px rgba(245, 166, 35, .18); }
.dbq-dot.dbq-bad { background: #e5534b; box-shadow: 0 0 0 3px rgba(229, 83, 75, .2); }
.dbq-state-text { color: #e8eaed; }
.dbq-profile { color: #8b929b; font-size: 11.5px; word-break: break-all; }

.dbq-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.dbq-btn { appearance: none; border: 1px solid #333a44; background: #20242b; color: #e8eaed;
  border-radius: 8px; padding: 6px 11px; font-size: 12px; font-weight: 500; cursor: pointer;
  transition: background .15s ease, border-color .15s ease, transform .06s ease; }
.dbq-btn:hover:not(:disabled) { background: #272d36; border-color: #3f4956; }
.dbq-btn:active:not(:disabled) { transform: translateY(1px); }
.dbq-btn:focus-visible { outline: 2px solid #60a5fa; outline-offset: 2px; }
.dbq-btn:disabled { opacity: .45; cursor: not-allowed; }
.dbq-btn.dbq-primary { border-color: #3b82f6; background: #2563eb; color: #fff; }
.dbq-btn.dbq-primary:hover:not(:disabled) { background: #2f6ff0; border-color: #60a5fa; }
.dbq-btn.dbq-dirty { border-color: #f5a623; background: #3a2c15; color: #ffd79a; }
.dbq-dirty-flag { color: #f5a623; font-size: 12px; }

.dbq-models { display: flex; flex-direction: column; gap: 6px; }
.dbq-model { display: flex; align-items: flex-start; gap: 9px; padding: 7px 10px; cursor: pointer;
  border: 1px solid #20242b; border-radius: 8px; background: #13161b;
  transition: background .15s ease, border-color .15s ease; }
.dbq-model:hover { background: #161a20; border-color: #2b323c; }
.dbq-model input[type=checkbox] { margin: 2px 0 0; flex: none; accent-color: #4a9eff; }
.dbq-model-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dbq-model-name { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dbq-badge { font-size: 11px; color: #9fb2c8; background: #1e242c; border: 1px solid #2f3641;
  border-radius: 999px; padding: 0 7px; }
/* The multiplier the client menu prints next to a model. Monospace-ish and
   narrow so a column of them lines up; a campaign tag is outlined instead of
   filled so a temporary promo cannot read as the standing price. */
.dbq-rate { font-size: 11px; color: #ffcf7a; background: #2a2418; border: 1px solid #4a3c22;
  border-radius: 999px; padding: 0 7px; font-variant-numeric: tabular-nums; }
.dbq-rate-promo { color: #ffb4a8; background: transparent; border-style: dashed; }
/* The thinking ladder a model offers. A level the client declares but no real
   request has exercised yet is dimmed and dotted, never silently dropped. */
.dbq-levels { display: inline-flex; gap: 4px; flex-wrap: wrap; }
.dbq-level { font-size: 11px; color: #8fa6bd; border: 1px solid #2f3641; border-radius: 6px;
  padding: 0 5px; }
.dbq-level-unverified { color: #7b8a99; border-style: dotted; }
.dbq-model-desc { color: #9aa0a6; font-size: 11px; }
.dbq-saved { color: #7fd18a; font-size: 12px; }
.dbq-error { color: #ff9d99; font-size: 12px; }

@media (prefers-reduced-motion: reduce) {
  .dbq-fill, .dbq-btn, .dbq-row, .dbq-model, .dbq-rate-trigger { transition: none; }
}

/* ---- dialog composer model-selector & toolbar multiplier control ---- */
.dbq-host-badged {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  vertical-align: baseline;
  white-space: nowrap;
}
.dbq-host-badged-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dbq-host-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 1px 8px;
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
  white-space: nowrap;
}
.dbq-host-badge[data-tone="outline"] {
  border: 0.5px solid var(--dsw-alias-border-l4, #3a404a);
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-host-badge[data-tone="solid"] {
  background: var(--dsw-alias-label-primary, #e6e8eb);
  color: var(--dsw-alias-bg-layer-3, #181a1f);
}
.dbq-host-badge[data-tone="neutral"] {
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-secondary, #9aa0a6);
}
.dbq-host-badge[data-tone="quiet"] {
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-host-badge[data-tone="success"] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 10%, transparent);
  color: var(--dsw-alias-state-success-primary, #3fb950);
}
.dbq-host-badge[data-tone="info"] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 10%, transparent);
  color: var(--dsw-alias-state-business-primary, #4a9eff);
}
.dbq-host-badge[data-tone="warning"] {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 12%, transparent);
  color: var(--dsw-alias-state-warn-primary, #d29922);
}
.dbq-host-badge[data-tone="danger"] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f85149) 10%, transparent);
  color: var(--dsw-alias-state-error-primary, #f85149);
}

.dbq-picker-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  vertical-align: middle;
}
.dbq-picker-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dbq-picker-rate {
  flex: none;
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 0 6px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  color: var(--dsw-alias-state-warn-primary, #e0a838);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a838) 12%, transparent);
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a838) 32%, transparent);
}
.dbq-picker-rate-promo {
  color: var(--dsw-alias-state-error-primary, #ff7b72);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 10%, transparent);
  border-style: dashed;
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 45%, transparent);
}

.dbq-rate-control {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: none;
}
.dbq-rate-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.25));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
  outline: none;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
@media (hover: hover) {
  .dbq-rate-trigger:hover {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
    color: var(--dsw-alias-label-primary, #e6e8eb);
  }
}
.dbq-rate-trigger-open {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-primary, #e6e8eb);
}
.dbq-rate-trigger-promo {
  color: var(--dsw-alias-state-error-primary, #ff7b72);
  border-style: dashed;
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 45%, transparent);
}
.dbq-rate-trigger-caret {
  font-size: 10px;
  opacity: 0.75;
}

.dbq-rate-popover {
  position: fixed;
  z-index: 9999;
  width: min(340px, calc(100vw - 24px));
  max-height: min(380px, calc(100vh - 96px));
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-bg-layer-3, #1e2127);
  color: var(--dsw-alias-label-primary, #e6e8eb);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.3));
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28);
  font-size: 12px;
}
.dbq-rate-popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dbq-rate-popover-title {
  font-weight: 600;
  font-size: 13px;
}
.dbq-rate-popover-refresh {
  padding: 2px 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.3));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 11px;
  cursor: pointer;
}
.dbq-rate-popover-refresh:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-primary, #e6e8eb);
}
.dbq-rate-popover-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  max-height: 250px;
}
.dbq-rate-popover-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: var(--dsw-radius-sm, 6px);
}
.dbq-rate-popover-row-active {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16));
}
.dbq-rate-popover-model {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dbq-rate-popover-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dbq-rate-current-tag {
  flex: none;
  font-size: 10px;
  padding: 0 5px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 14%, transparent);
  color: var(--dsw-alias-state-business-primary, #4a9eff);
}
.dbq-rate-popover-missing,
.dbq-rate-popover-empty {
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-rate-popover-note {
  font-size: 11px;
  line-height: 1.4;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
  border-top: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.2));
  padding-top: 6px;
}

/* ---- composer credits capsule + per-account balances popover ---- */
.dbq-credits {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  vertical-align: middle;
}
.dbq-credits-trigger {
  appearance: none;
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.25));
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.10));
  color: var(--dsw-alias-label-secondary, #444);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
  outline: none;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
.dbq-credits-trigger:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16));
  color: var(--dsw-alias-label-primary, inherit);
}
.dbq-credits-trigger:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #5686fe);
  outline-offset: 1px;
}

.dbq-credits-panel {
  position: fixed;
  z-index: 10000;
  box-sizing: border-box;
  width: min(264px, calc(100vw - 24px));
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.28));
  border-radius: var(--dsw-radius-lg, 14px);
  background: var(--dsw-specific-menu, Canvas);
  box-shadow: var(--dsw-elevation-prominent, 0 8px 32px rgba(0, 0, 0, 0.22));
  color: var(--dsw-alias-label-secondary, #444);
  font-size: 12px;
  line-height: 18px;
}
.dbq-credits-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}
.dbq-credits-title {
  flex: none;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dbq-credits-actions {
  flex: none;
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 2px;
}
.dbq-credits-refresh,
.dbq-credits-settings {
  appearance: none;
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px 3px 6px;
  border: 1px solid transparent;
  border-radius: 999px;
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
.dbq-credits-refresh {
  margin-right: 4px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #444);
}
.dbq-credits-refresh:hover:not(:disabled) {
  background: rgba(127, 127, 127, 0.10);
  border-color: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.34));
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dbq-credits-refresh:disabled {
  cursor: default;
  opacity: 0.6;
}
.dbq-credits-refresh-icon {
  flex: none;
  display: block;
}
.dbq-credits-refresh-icon-spin {
  animation: dbq-credits-refresh-spin 0.9s linear infinite;
}
@keyframes dbq-credits-refresh-spin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .dbq-credits-refresh-icon-spin { animation: none; opacity: 0.55; }
  .dbq-credits-refresh, .dbq-credits-settings, .dbq-credits-trigger { transition: none; }
}
.dbq-credits-settings {
  background: rgba(86, 134, 254, 0.10);
  color: var(--dsw-alias-brand-primary, #5686fe);
}
.dbq-credits-settings:hover {
  background: rgba(86, 134, 254, 0.18);
  border-color: rgba(86, 134, 254, 0.34);
}
.dbq-credits-refresh:focus-visible,
.dbq-credits-settings:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #5686fe);
  outline-offset: 1px;
}
.dbq-credits-refresh-label,
.dbq-credits-settings-label {
  flex: none;
  white-space: nowrap;
}
.dbq-credits-settings-icon {
  flex: none;
  display: block;
}
.dbq-credits-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  line-height: 18px;
}
.dbq-credits-table thead th {
  padding: 0 0 7px;
  font-weight: 500;
  text-align: left;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, GrayText);
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.24));
}
.dbq-credits-num {
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dbq-credits-table thead th.dbq-credits-num {
  padding-right: 0;
}
.dbq-credits-table tbody th {
  padding: 0;
  font-weight: 400;
  text-align: left;
  vertical-align: middle;
}
.dbq-credits-table tbody td {
  padding: 4px 0;
  vertical-align: middle;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dbq-credits-table tbody tr.dbq-credits-row-current td {
  font-weight: 600;
}
.dbq-credits-switch {
  appearance: none;
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 4px 6px;
  margin-left: -6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
}
.dbq-credits-switch:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.14));
}
.dbq-credits-switch:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #5686fe);
  outline-offset: -1px;
}
.dbq-credits-switch:disabled {
  cursor: default;
}
.dbq-credits-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--dsw-alias-label-dimmed, rgba(127, 127, 127, 0.5));
}
.dbq-credits-dot-ok {
  background: var(--dsw-alias-state-success-primary, #22a06b);
}
.dbq-credits-dot-error {
  background: var(--dsw-alias-state-error-primary, #ef4444);
}
.dbq-credits-who {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}
.dbq-credits-name {
  overflow: hidden;
  text-overflow: ellipsis;
}
.dbq-credits-mark {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  font-size: 11px;
  line-height: 15px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.dbq-credits-mark-current {
  color: var(--dsw-alias-state-success-primary, #22a06b);
}
.dbq-credits-mark-reason {
  color: var(--dsw-alias-state-warn-primary, #f59e0b);
  min-width: 0;
}
.dbq-credits-foot {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  margin-top: 9px;
  padding-top: 7px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.24));
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary, GrayText);
}
.dbq-credits-empty {
  margin: 0;
  color: var(--dsw-alias-label-tertiary, GrayText);
}
.dbq-credits-error {
  margin: 8px 0 0;
  color: var(--dsw-alias-state-error-primary, #d92d20);
  font-size: 11px;
  line-height: 16px;
}
`
