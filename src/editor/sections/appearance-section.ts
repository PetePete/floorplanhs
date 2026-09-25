/** Appearance tab: renderer quality, lighting look, and the card's own chrome. */

import { html } from 'lit';
import type { TemplateResult } from 'lit';
import {
  DEFAULT_RENDER_CONFIG,
  DEFAULT_UI_CONFIG,
  type RenderConfig,
  type UiConfig,
} from '@/types/config';
import {
  colorField,
  numberField,
  sectionTitle,
  selectField,
  sliderRow,
  switchRow,
  textField,
} from '@/editor/editor-styles';
import type { EditorContext } from '@/editor/editor-styles';

function renderOf(ctx: EditorContext): RenderConfig {
  return ctx.config.render ?? {};
}

function uiOf(ctx: EditorContext): UiConfig {
  return ctx.config.ui ?? {};
}

function patchRender(ctx: EditorContext, patch: Partial<RenderConfig>, immediate = false): void {
  ctx.update({ render: { ...renderOf(ctx), ...patch } }, immediate);
}

function patchUi(ctx: EditorContext, patch: Partial<UiConfig>, immediate = false): void {
  ctx.update({ ui: { ...uiOf(ctx), ...patch } }, immediate);
}

export function renderAppearanceSection(ctx: EditorContext): TemplateResult {
  const r = renderOf(ctx);
  const ui = uiOf(ctx);
  const d = DEFAULT_RENDER_CONFIG;
  const du = DEFAULT_UI_CONFIG;

  return html`
    <div class="section">
      ${sectionTitle(
        ctx.t('editor.quality', 'Rendering'),
        ctx.t(
          'editor.quality_desc',
          'Auto picks a tier from the device. Drop to medium or low on wall tablets.',
        ),
      )}
      <div class="grid two">
        ${selectField({
          label: ctx.t('editor.render_quality', 'Quality'),
          value: r.quality ?? d.quality,
          options: [
            { value: 'auto', label: ctx.t('editor.quality_auto', 'Auto (recommended)') },
            { value: 'high', label: ctx.t('editor.quality_high', 'High') },
            { value: 'medium', label: ctx.t('editor.quality_medium', 'Medium') },
            { value: 'low', label: ctx.t('editor.quality_low', 'Low') },
          ],
          onChange: (v) =>
            patchRender(ctx, { quality: v as NonNullable<RenderConfig['quality']> }, true),
        })}
        ${numberField({
          label: ctx.t('editor.max_pixel_ratio', 'Max pixel ratio'),
          value: r.maxPixelRatio,
          min: 0.5,
          max: 3,
          step: 0.25,
          placeholder: String(d.maxPixelRatio),
          helper: ctx.t('editor.max_pixel_ratio_help', 'Lower = fewer pixels to shade. 1 is fine on tablets.'),
          onChange: (v) => patchRender(ctx, { maxPixelRatio: v }),
        })}
      </div>
      ${switchRow({
        label: ctx.t('editor.on_demand', 'On-demand rendering'),
        checked: r.onDemand ?? d.onDemand,
        helper: ctx.t(
          'editor.on_demand_help',
          'Stop drawing frames when nothing changed. Big battery win; leave this on.',
        ),
        onChange: (v) => patchRender(ctx, { onDemand: v }, true),
      })}
      ${numberField({
        label: ctx.t('editor.fps_limit', 'FPS limit'),
        value: r.fpsLimit,
        min: 10,
        max: 120,
        step: 1,
        placeholder: String(d.fpsLimit),
        helper: ctx.t('editor.fps_limit_help', 'Caps the frame rate while the view is animating.'),
        onChange: (v) => patchRender(ctx, { fpsLimit: v }),
      })}

      ${sectionTitle(ctx.t('editor.lighting', 'Light & atmosphere'))}
      ${sliderRow({
        label: ctx.t('editor.exposure', 'Exposure'),
        value: r.exposure ?? d.exposure,
        min: 0.2,
        max: 3,
        step: 0.05,
        helper: ctx.t('editor.exposure_help', 'Overall brightness of the tone-mapped image.'),
        onChange: (v) => patchRender(ctx, { exposure: v }),
      })}
      ${sliderRow({
        label: ctx.t('editor.ambient', 'Ambient intensity'),
        value: r.ambientIntensity ?? d.ambientIntensity,
        min: 0,
        max: 1.5,
        step: 0.01,
        helper: ctx.t(
          'editor.ambient_help',
          'Base fill so a house with every light off is readable rather than black.',
        ),
        onChange: (v) => patchRender(ctx, { ambientIntensity: v }),
      })}
      ${sliderRow({
        label: ctx.t('editor.room_fill_falloff', 'Light pools'),
        value: r.roomFillFalloff ?? d.roomFillFalloff,
        min: 0,
        max: 1,
        step: 0.05,
        helper: ctx.t(
          'editor.room_fill_falloff_help',
          'Shapes a lit room into pools under its lamps instead of one flat tint. 0 is the flat wash.',
        ),
        onChange: (v) => patchRender(ctx, { roomFillFalloff: v }),
      })}
      ${switchRow({
        label: ctx.t('editor.room_fill_walls', 'Light the walls too'),
        checked: r.roomFillWalls ?? d.roomFillWalls,
        helper: ctx.t(
          'editor.room_fill_walls_help',
          'Lets a pool climb the wall beside its lamp, on the side the lamp is on. Off keeps the light on the floors.',
        ),
        onChange: (v) => patchRender(ctx, { roomFillWalls: v }, true),
      })}
      ${sliderRow({
        label: ctx.t('editor.lit_edges', 'Tint the outlines'),
        value: r.litEdges ?? d.litEdges,
        min: 0,
        max: 1,
        step: 0.05,
        helper: ctx.t(
          'editor.lit_edges_help',
          'How much of a lit room shows in its lines. 0 leaves the drawing in one ink and lets the pools of light carry the lamp.',
        ),
        onChange: (v) => patchRender(ctx, { litEdges: v }),
      })}
      ${sliderRow({
        label: ctx.t('editor.glow', 'Lamp glow'),
        value: r.glow ?? d.glow,
        min: 0,
        max: 2,
        step: 0.05,
        helper: ctx.t('editor.glow_help', 'Halo around a lamp that is drawn. 0 leaves it off.'),
        onChange: (v) => patchRender(ctx, { glow: v }),
      })}
      ${colorField({
        label: ctx.t('editor.background', 'Background'),
        value: r.background ?? '',
        placeholder: ctx.t('editor.background_placeholder', 'empty = follow the dashboard theme'),
        helper: ctx.t('editor.background_help', 'CSS colour for the area around the house.'),
        onChange: (v) => patchRender(ctx, { background: v || undefined }),
      })}

      ${sectionTitle(
        ctx.t('editor.ui', 'Card interface'),
        ctx.t('editor.ui_desc', 'Which controls are shown on top of the 3D view.'),
      )}
      ${switchRow({
        label: ctx.t('editor.show_toolbar', 'Toolbar'),
        checked: ui.showToolbar ?? du.showToolbar,
        onChange: (v) => patchUi(ctx, { showToolbar: v }, true),
      })}
      ${switchRow({
        label: ctx.t('editor.show_level_selector', 'Level selector'),
        checked: ui.showLevelSelector ?? du.showLevelSelector,
        onChange: (v) => patchUi(ctx, { showLevelSelector: v }, true),
      })}
      ${switchRow({
        label: ctx.t('editor.show_section_controls', 'Cross-section controls'),
        checked: ui.showSectionControls ?? du.showSectionControls,
        onChange: (v) => patchUi(ctx, { showSectionControls: v }, true),
      })}
      ${switchRow({
        label: ctx.t('editor.show_notifications', 'State change notifications'),
        checked: ui.showNotifications ?? du.showNotifications,
        helper: ctx.t(
          'editor.show_notifications_help',
          'Report it in the corner when a placed entity changes, whoever changed it. A panel on a wide card, a toast on a phone.',
        ),
        onChange: (v) => patchUi(ctx, { showNotifications: v }, true),
      })}
      ${ui.showNotifications ?? du.showNotifications
        ? numberField({
            label: ctx.t('editor.notification_limit', 'Notifications kept'),
            value: ui.notificationLimit ?? du.notificationLimit,
            min: 1,
            max: 20,
            step: 1,
            helper: ctx.t(
              'editor.notification_limit_help',
              'How many the panel keeps. A phone shows the newest few and lets them go.',
            ),
            onChange: (v) => patchUi(ctx, { notificationLimit: v }, true),
          })
        : ''}
      ${switchRow({
        label: ctx.t('editor.show_fps', 'FPS counter'),
        checked: ui.showFps ?? du.showFps,
        helper: ctx.t('editor.show_fps_help', 'Diagnostics only.'),
        onChange: (v) => patchUi(ctx, { showFps: v }, true),
      })}
      <div class="grid two">
        ${selectField({
          label: ctx.t('editor.theme', 'Theme'),
          value: ui.theme ?? du.theme,
          options: [
            { value: 'auto', label: ctx.t('editor.theme_auto', 'Follow Home Assistant') },
            { value: 'light', label: ctx.t('editor.theme_light', 'Light') },
            { value: 'dark', label: ctx.t('editor.theme_dark', 'Dark') },
          ],
          onChange: (v) => patchUi(ctx, { theme: v as NonNullable<UiConfig['theme']> }, true),
        })}
        ${textField({
          label: ctx.t('editor.height', 'Height'),
          value: ui.height ?? '',
          placeholder: du.height,
          helper: ctx.t('editor.height_help', 'Any CSS length. Ignored in panel mode.'),
          onChange: (v) => patchUi(ctx, { height: v || undefined }),
        })}
      </div>
      ${textField({
        label: ctx.t('editor.aspect_ratio', 'Aspect ratio'),
        value: ui.aspectRatio ?? '',
        placeholder: '16:9',
        helper: ctx.t('editor.aspect_ratio_help', 'Overrides the height when set, e.g. 16:9 or 4:3.'),
        onChange: (v) => patchUi(ctx, { aspectRatio: v || undefined }),
      })}
    </div>
  `;
}
