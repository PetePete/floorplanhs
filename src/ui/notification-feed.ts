/**
 * The corner that says what just happened.
 *
 * Two shapes, because a phone and a wall-mounted monitor want opposite things
 * from the same information:
 *
 *  - **Panel** (a card with room). The last few changes stay on screen, newest
 *    first, with the time they happened. You look away, you look back, and you
 *    can still see that the garage opened while you were in the kitchen.
 *  - **Toast** (a narrow card). A change appears, is read, and leaves. A phone
 *    screen is mostly floorplan, and nothing may sit on it permanently.
 *
 * The list is pushed in imperatively rather than held as a property, for the
 * same reason the HUD's toasts are: these are events, not state, and a property
 * would mean the card re-rendering its whole chrome tree on every light that
 * changes anywhere in the house.
 */

import { css, html, nothing, type TemplateResult } from 'lit';
import { property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import { defineFp, FpBaseElement } from '@/ui/base-element';
import { icon, resolveIconName } from '@/ui/icons';
import { NOTIFICATION_LIMIT, type StateChange } from '@/ha/notifications';

interface Entry extends StateChange {
  id: number;
  leaving: boolean;
}

/** A phone shows the news, not a log: three at once is already a lot of screen. */
const TOAST_VISIBLE = 3;

@defineFp('fp3d-notification-feed')
export class Fp3dNotificationFeed extends FpBaseElement {
  static override styles = [
    FpBaseElement.styles,
    css`
      :host {
        display: block;
        pointer-events: none;
      }

      .list {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 4px;
      }

      .panel {
        display: flex;
        flex-direction: column;
        gap: 1px;
        padding: 4px;
        border-radius: var(--fp3d-chrome-radius);
        width: var(--fp3d-notify-width, 264px);
        max-width: 100%;
        box-sizing: border-box;
        pointer-events: auto;
      }

      .label {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 2px 4px 4px 8px;
        font-size: 9.5px;
        font-weight: 600;
        letter-spacing: var(--fp3d-label-tracking);
        text-transform: uppercase;
        color: var(--fp3d-text-dim);
      }

      .label .rule {
        flex: 1;
        height: 1px;
        background: var(--fp3d-divider);
      }

      .row {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        min-height: 34px;
        padding: 0 8px;
        box-sizing: border-box;
        border: none;
        border-radius: var(--fp3d-chrome-radius);
        background: none;
        color: var(--fp3d-text);
        font: inherit;
        font-size: 13px;
        text-align: left;
        cursor: pointer;
        pointer-events: auto;
        animation: fp3d-notify-in var(--fp3d-normal) var(--fp3d-ease);
      }

      .row:hover {
        background: var(--fp3d-hover);
      }

      .row .fp-icon {
        width: 17px;
        height: 17px;
        flex: none;
        opacity: 0.8;
      }

      /* On, open, playing: the same "this is happening" the markers use. */
      .row[data-active='true'] .fp-icon,
      .row[data-active='true'] .state {
        color: var(--fp3d-accent);
        opacity: 1;
      }

      .name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .state {
        flex: none;
        max-width: 42%;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 12px;
        font-weight: 600;
      }

      .time {
        flex: none;
        font-size: 10.5px;
        font-variant-numeric: tabular-nums;
        color: var(--fp3d-text-dim);
      }

      /* Finger-sized and on a ground of its own, like the other folds. */
      .fold {
        min-width: 30px;
        min-height: 24px;
        display: grid;
        place-items: center;
        border: none;
        border-radius: var(--fp3d-chrome-radius);
        background: var(--fp3d-hover);
        color: var(--fp3d-text-dim);
        cursor: pointer;
        pointer-events: auto;
      }

      .fold:hover {
        color: var(--fp3d-text);
      }

      .fold .fp-icon {
        width: 16px;
        height: 16px;
      }

      .peek {
        display: flex;
        align-items: center;
        gap: 6px;
        min-height: 32px;
        padding: 0 10px;
        border: none;
        border-radius: var(--fp3d-chrome-radius);
        color: var(--fp3d-text);
        font: inherit;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        pointer-events: auto;
      }

      .peek:hover {
        background: var(--fp3d-hover);
      }

      .peek .fp-icon {
        width: 16px;
        height: 16px;
        opacity: 0.8;
      }

      /* A toast is the same row with a ground of its own under it. */
      .toast {
        width: auto;
        max-width: min(320px, 78vw);
        min-height: 38px;
        padding: 6px 12px;
        border-radius: var(--fp3d-radius);
      }

      .toast.leaving {
        animation: fp3d-notify-out var(--fp3d-fast) var(--fp3d-ease) forwards;
      }

      @keyframes fp3d-notify-in {
        from {
          opacity: 0;
          transform: translateY(6px);
        }
      }

      @keyframes fp3d-notify-out {
        to {
          opacity: 0;
          transform: translateY(4px);
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .row {
          animation: none;
        }
      }
    `,
  ];

  /** How many the panel keeps. Toasts show fewer; see `TOAST_VISIBLE`. */
  @property({ type: Number }) limit = NOTIFICATION_LIMIT;

  /** Milliseconds a toast stays up. The panel does not leave, and ignores it. */
  @property({ type: Number }) duration = 5000;

  @state() private entries: Entry[] = [];
  @state() private collapsed = false;

  private nextId = 1;
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();

  private get toastMode(): boolean {
    return this.size === 'narrow';
  }

  private get keep(): number {
    return Math.max(1, this.toastMode ? Math.min(this.limit, TOAST_VISIBLE) : this.limit);
  }

  /**
   * Add what just happened.
   *
   * One row per entity: a lamp somebody is flicking would otherwise take all
   * five slots and push the rest of the house off the panel, and of its two
   * lines the older was never the one you wanted.
   */
  push(changes: readonly StateChange[]): void {
    if (changes.length === 0) return;

    let next = this.entries;
    for (const change of changes) {
      next = next.filter((entry) => entry.entityId !== change.entityId);
      next = [...next, { ...change, id: this.nextId++, leaving: false }];
    }
    this.entries = next.slice(-this.keep);

    // Whatever fell off the end must not come back later to dismiss a live row.
    for (const id of [...this.timers.keys()]) {
      if (!this.entries.some((entry) => entry.id === id)) this.clearTimer(id);
    }
    if (this.toastMode) for (const entry of this.entries) this.arm(entry.id);
    // Folded stays folded. A panel that springs back open on the next change is
    // not something you can put away, and the chip carries the count anyway.
  }

  clear(): void {
    for (const id of [...this.timers.keys()]) this.clearTimer(id);
    this.entries = [];
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    for (const id of [...this.timers.keys()]) this.clearTimer(id);
  }

  protected override updated(changed: Map<PropertyKey, unknown>): void {
    super.updated(changed);
    // A card that has just been made narrow holds rows nothing will ever
    // dismiss; one made wide holds timers that would empty a panel whose whole
    // job is to keep the last five.
    if (changed.has('size')) this.syncTimers();
  }

  private syncTimers(): void {
    for (const id of [...this.timers.keys()]) this.clearTimer(id);
    if (!this.toastMode) return;
    this.entries = this.entries.slice(-this.keep);
    for (const entry of this.entries) this.arm(entry.id);
  }

  private arm(id: number): void {
    if (this.timers.has(id)) return;
    this.timers.set(
      id,
      setTimeout(() => this.dismiss(id), Math.max(1000, this.duration)),
    );
  }

  private clearTimer(id: number): void {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
  }

  private dismiss(id: number): void {
    this.clearTimer(id);
    if (this.reducedMotion) {
      this.entries = this.entries.filter((entry) => entry.id !== id);
      return;
    }
    this.entries = this.entries.map((entry) =>
      entry.id === id ? { ...entry, leaving: true } : entry,
    );
    setTimeout(() => {
      this.entries = this.entries.filter((entry) => entry.id !== id);
    }, 160);
  }

  private timeOf(at: number): string {
    const language = this.hass?.locale?.language ?? this.hass?.language ?? 'en';
    try {
      return new Date(at).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  protected override render(): TemplateResult | typeof nothing {
    if (this.entries.length === 0) return nothing;

    if (this.toastMode) {
      return html`
        <div class="list" role="log" aria-live="polite">
          ${repeat(
            this.entries,
            (entry) => entry.id,
            (entry) => this.renderRow(entry, true),
          )}
        </div>
      `;
    }

    if (this.collapsed) {
      return html`
        <button
          class="surface peek"
          aria-expanded="false"
          title=${this.t('ui.notify.expand', 'Show activity')}
          @click=${() => {
            this.collapsed = false;
          }}
        >
          ${icon('bell')}
          <span>${this.entries.length}</span>
        </button>
      `;
    }

    // Newest first: the line you came to this panel for is the one on top.
    const ordered = [...this.entries].reverse();
    return html`
      <div class="panel surface" role="log" aria-live="polite">
        <div class="label">
          <span>${this.t('ui.notify.title', 'Activity')}</span>
          <span class="rule"></span>
          <button class="fold" title=${this.t('ui.notify.clear', 'Clear')} @click=${() => this.clear()}>
            ${icon('close')}
          </button>
          <button
            class="fold"
            aria-expanded="true"
            title=${this.t('ui.notify.collapse', 'Hide activity')}
            @click=${() => {
              this.collapsed = true;
            }}
          >
            ${icon('chevronDown')}
          </button>
        </div>
        ${repeat(
          ordered,
          (entry) => entry.id,
          (entry) => this.renderRow(entry, false),
        )}
      </div>
    `;
  }

  private renderRow(entry: Entry, toast: boolean): TemplateResult {
    const glyph = resolveIconName(entry.icon, 'info');
    return html`
      <button
        class="row ${toast ? 'surface toast' : ''} ${entry.leaving ? 'leaving' : ''}"
        data-active=${entry.active ? 'true' : 'false'}
        title=${this.t('ui.notify.change', '{name}: {from} → {to}', {
          name: entry.label,
          from: entry.from,
          to: entry.to,
        })}
        @click=${() => this.emit('fp3d-notification-open', { entityId: entry.entityId })}
      >
        ${icon(glyph)}
        <span class="name">${entry.label}</span>
        <span class="state">${entry.to}</span>
        ${toast ? nothing : html`<span class="time">${this.timeOf(entry.at)}</span>`}
      </button>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'fp3d-notification-feed': Fp3dNotificationFeed;
  }
}
