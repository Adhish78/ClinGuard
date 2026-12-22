/**
 * Read-only UI Kit entrypoint (`render: native`) for `jiraServiceManagement:portalRequestDetailPanel`.
 *
 * Architecture & Callers:
 * - Declared in `manifest.yml` (`clinguard-portal-panel`, resource `frontend/portalPanel`,
 *   bound to `portalPanelResolverFn`).
 * - Consumes the closed `PortalReleaseStatusDto` from `src/resolvers/portalPanelResolver.ts`
 *   (projected by `src/resolvers/portalViewModel.ts`) using strictly `@forge/react` UI Kit
 *   components (`ADR-0004`).
 * - Deliberately exposes only non-production `TST`/`SUP` **EHR Build Validation** gates and
 *   21 CFR Part 11 **Approved for Prod EHR** / hold status—omitting internal **Major CAPA**
 *   keys, confidential clinical deviation state, AI copilot controls, and cross-product graph links.
 */
import React, { useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import ForgeReconciler, {
  Box,
  Heading,
  Inline,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  useProductContext,
} from '@forge/react';
import {
  compactCardStyle,
  compactRootStyle,
  headerDividerStyle,
  insetPanelStyle,
  portalTileStyle,
} from './uiStyles';

// -----------------------------------------------------------------------------
// Portal Release Status Component
// -----------------------------------------------------------------------------

/**
 * Compact read-only UI Kit (`render: native`) view for
 * `jiraServiceManagement:portalRequestDetailPanel`.
 * Displays `TST` / `SUP` EHR validation status and Part 11 release hold state.
 */
const PortalPanel = () => {
  // JSM portal contexts expose the request key under `extension.request.key`, with `extension.issue.key` as fallback.
  const productContext = useProductContext();
  const issueKey =
    productContext?.extension?.request?.key ?? productContext?.extension?.issue?.key ?? null;

  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState(null);

  // Fetch the read-only EHR release-gate projection whenever the active portal request changes.
  useEffect(() => {
    let active = true;

    async function load() {
      setLoading(true);
      setErrorMsg(null);
      try {
        // Omit `issueKey` when absent so the resolver can inspect `context.extension` directly.
        const result = await invoke('getPortalReleaseStatus', issueKey ? { issueKey } : {});
        if (active) {
          setStatus(result);
        }
      } catch (err) {
        // Surface permission or lookup failures cleanly without leaving stale status state.
        if (active) {
          setErrorMsg(
            err instanceof Error ? err.message : 'Unable to load EHR validation release status.'
          );
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }

    load();

    // Prevent late async responses from updating state after unmount or `issueKey` transition.
    return () => {
      active = false;
    };
  }, [issueKey]);

  return (
    <Box xcss={compactRootStyle}>
      <Box xcss={compactCardStyle}>
        <Stack space="space.200">
          <Box xcss={headerDividerStyle}>
            <Inline spread="space-between" alignBlock="center" shouldWrap rowSpace="space.075">
              <Heading as="h3">ClinGuard Software Release Check (EHR)</Heading>
              {status?.changeId && <Lozenge appearance="default">{status.changeId}</Lozenge>}
            </Inline>
          </Box>

          {loading ? (
            <Box xcss={insetPanelStyle}>
              <Inline space="space.150" alignBlock="center">
                <Spinner size="medium" />
                <Text color="color.text.subtle">Loading release readiness status...</Text>
              </Inline>
            </Box>
          ) : errorMsg || !status ? (
            <SectionMessage title="ClinGuard Software Release Check (EHR)" appearance="warning">
              <Text>{errorMsg ?? 'Release readiness status is currently unavailable.'}</Text>
            </SectionMessage>
          ) : (
            <Stack space="space.200">
              {/* Primary hold-status banner driven by backend precedence (`PROMOTION_BLOCKED` > `TST_FAILED` > `APPROVED_FOR_PROD_EHR`). */}
              <SectionMessage title={status.sectionTitle} appearance={status.sectionAppearance}>
                <Text>{status.summaryText}</Text>
              </SectionMessage>

              {/* Responsive 3-tile status summary for Test Check (TST), Staging Check (SUP), and Production Release. */}
              <Inline space="space.150" rowSpace="space.150" alignBlock="stretch" shouldWrap>
                <Box xcss={portalTileStyle}>
                  <Stack space="space.075" alignInline="start">
                    <Text size="small" weight="semibold" color="color.text.subtle">
                      Test Check (TST):
                    </Text>
                    <Lozenge appearance={status.tstLozengeAppearance}>{status.tstStatusLabel}</Lozenge>
                  </Stack>
                </Box>
                <Box xcss={portalTileStyle}>
                  <Stack space="space.075" alignInline="start">
                    <Text size="small" weight="semibold" color="color.text.subtle">
                      Staging Check (SUP):
                    </Text>
                    <Lozenge appearance={status.supLozengeAppearance}>{status.supStatusLabel}</Lozenge>
                  </Stack>
                </Box>
                <Box xcss={portalTileStyle}>
                  <Stack space="space.075" alignInline="start">
                    <Text size="small" weight="semibold" color="color.text.subtle">
                      Production Release:
                    </Text>
                    <Lozenge appearance={status.holdLozengeAppearance}>{status.holdLabel}</Lozenge>
                  </Stack>
                </Box>
              </Inline>

              {/* Display the EHR Change ID and latest UTC validation timestamp when available. */}
              {status.changeId && (
                <Inline space="space.200" rowSpace="space.075" shouldWrap>
                  <Text size="small" color="color.text.subtle">
                    {`Change ID: ${status.changeId}`}
                  </Text>
                  {status.latestValidationAtUtc && (
                    <Text size="small" color="color.text.subtle">
                      {`Last Validation (UTC): ${status.latestValidationAtUtc}`}
                    </Text>
                  )}
                </Inline>
              )}
            </Stack>
          )}
        </Stack>
      </Box>
    </Box>
  );
};

// -----------------------------------------------------------------------------
// Forge UI Kit Mount Point
// -----------------------------------------------------------------------------

ForgeReconciler.render(
  <React.StrictMode>
    <PortalPanel />
  </React.StrictMode>
);
