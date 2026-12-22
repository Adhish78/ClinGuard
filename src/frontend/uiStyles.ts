/**
 * Shared Atlassian Design System (`xcss`) tokens and container styles for ClinGuard's
 * pure UI Kit (`@forge/react` `render: native`) surfaces.
 *
 * Keeps card elevation, borders, corner radii, section dividers, and internal padding
 * consistent across `issue-panel.jsx`, `admin-page.jsx`, `portal-panel.jsx`, and `sop-byline.jsx`
 * without introducing raw HTML/CSS or decorative complexity.
 */
import type { ComponentProps } from 'react';
import type { Stack } from '@forge/react';
import { xcss } from '@forge/react';

type UiSpaceToken = NonNullable<ComponentProps<typeof Stack>['space']>;

/**
 * Type-checked semantic spacing tokens for pure UI Kit `Stack` / `Inline` layouts.
 * Centralizes rhythm in TypeScript so invalid tokens (such as `space.125`) fail
 * `tsc --noEmit` instead of silently collapsing to `0px` inside `.jsx` surfaces.
 */
export const UI_SPACE = {
  tight: 'space.050',     // label ↔ field, eyebrow ↔ heading
  compact: 'space.075',   // inline badge/link clusters, status strips
  subtitle: 'space.100',  // heading ↔ subtitle description, compact button rows
  card: 'space.150',      // vertical rhythm inside step & scenario cards
  group: 'space.200',     // between sibling cards / major groups inside a section
  section: 'space.250',   // between top-level section cards
} as const satisfies Record<string, UiSpaceToken>;

/** Primary bordered card for full-page `admin-page.jsx` sections. */
export const sectionCardStyle = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.250',
  width: '100%',
});

/** Primary bordered card for narrower panels (`issue-panel.jsx`, `portal-panel.jsx`, `sop-byline.jsx`). */
export const compactCardStyle = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.200',
  width: '100%',
});

/** Subtle sunken inset container for filter toolbars, form groups, and full-width panels. */
export const insetPanelStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.150',
  width: '100%',
});

/** Compact sunken strip for inline status pills (hugs content inside `Inline` headers). */
export const statusStripStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  paddingBlock: 'space.100',
  paddingInline: 'space.150',
});

/** Full-width sunken toolbar strip for filter bars and section status rows. */
export const toolbarStripStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  paddingBlock: 'space.100',
  paddingInline: 'space.150',
  width: '100%',
});

/** Highlighted demo strip card with subtle information border accent. */
export const demoBannerCardStyle = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border.information',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.250',
  width: '100%',
});

/** Bottom hairline divider separating panel headers from body content. */
export const headerDividerStyle = xcss({
  borderBottomColor: 'color.border',
  borderBottomWidth: 'border.width',
  borderBottomStyle: 'solid',
  paddingBlockEnd: 'space.150',
  width: '100%',
});

/** Top hairline divider separating card actions or footers from preceding content. */
export const topDividerStyle = xcss({
  borderTopColor: 'color.border',
  borderTopWidth: 'border.width',
  borderTopStyle: 'solid',
  paddingBlockStart: 'space.150',
  width: '100%',
});

/**
 * Full-width wrapper separating `TabPanel` content from the `TabList` underline.
 * `flexGrow: 1` + `width: '100%'` overrides `@atlaskit/tabs`'s `display: flex` panel shrinking.
 */
export const tabPanelBodyStyle = xcss({
  paddingBlockStart: 'space.200',
  width: '100%',
  flexGrow: 1,
});

/** Comfortable outer breathing room for `admin-page.jsx`. */
export const adminPageRootStyle = xcss({
  paddingBlock: 'space.100',
  paddingInline: 'space.050',
  width: '100%',
});

/** Comfortable outer breathing room for Confluence popup / compact panel surfaces. */
export const compactRootStyle = xcss({
  padding: 'space.050',
  width: '100%',
});

/** Full-width horizontal scroll safety wrapper for wide `DynamicTable` views on narrow viewports. */
export const tableScrollContainerStyle = xcss({
  overflowX: 'auto',
  width: '100%',
});

/** Constrains single-field admin inputs (such as Account ID reset) to a readable width. */
export const constrainedFieldStyle = xcss({
  maxWidth: '480px',
});

/** Responsive field column inside a wrapping `Inline` container (2+ columns on desktop). */
export const fieldItemStyle = xcss({
  flexGrow: 1,
  minWidth: '260px',
});

/** Responsive role-allowlist column inside a wrapping `Inline` container (3 columns on desktop). */
export const roleFieldItemStyle = xcss({
  flexGrow: 1,
  minWidth: '240px',
});

/** Responsive inset status tile for `portal-panel.jsx` checks. */
export const portalTileStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.150',
  flexGrow: 1,
  minWidth: '170px',
});

/** Responsive inset card for side-by-side Core Walkthrough steps and Additional Scenario tracks. */
export const demoStepCardStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.200',
  width: '300px',
  minWidth: '260px',
  flexGrow: 1,
});

/** Responsive inset card highlighting the currently recommended next step in the walkthrough. */
export const demoStepActiveCardStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border.information',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.200',
  width: '300px',
  minWidth: '260px',
  flexGrow: 1,
});

/** Compact elevated panel for full-width blocks inside Additional Scenarios (e.g. Target Ticket config). */
export const demoSubPanelStyle = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.200',
  width: '100%',
});

/** Compact elevated sub-card for each individual EHR release check option inside Additional Scenarios. */
export const demoScenarioRowStyle = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.200',
  width: '240px',
  minWidth: '220px',
  flexGrow: 1,
});

/** Compact elevated sub-card highlighting the recommended next EHR release check step. */
export const demoScenarioRowActiveStyle = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border.information',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.200',
  width: '240px',
  minWidth: '220px',
  flexGrow: 1,
});

/** Keeps the Target EHR Change Ticket input compact alongside its Save/Create buttons. */
export const demoTicketInputStyle = xcss({
  width: '260px',
  minWidth: '200px',
  maxWidth: '340px',
});

/** Clean top divider + spacing separating card footers (e.g. Inspect hints) from controls. */
export const cardFooterDividerStyle = xcss({
  borderTopColor: 'color.border',
  borderTopWidth: 'border.width',
  borderTopStyle: 'solid',
  paddingBlockStart: 'space.100',
  width: '100%',
});

/** Neutral full-width vertical workflow step row (Passed, Signed, Waiting, downstream Blocked). */
export const workflowStepRowStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.150',
  width: '100%',
});

/** Highlighted full-width vertical workflow step row for the active Next Step. */
export const workflowStepActiveRowStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border.information',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.150',
  width: '100%',
});

/** Danger-accented full-width vertical workflow step row for Patient-Data Lock blocks. */
export const workflowStepDangerRowStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border.danger',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.150',
  width: '100%',
});

/** Warning-accented full-width vertical workflow step row for EHR validation gate blocks. */
export const workflowStepWarningRowStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderColor: 'color.border.warning',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'radius.medium',
  padding: 'space.150',
  width: '100%',
});
