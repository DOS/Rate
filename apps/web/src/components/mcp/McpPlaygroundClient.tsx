'use client';

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import {
  AI_DIGEST_INSPECTOR_DEFAULT_LIMIT,
  AI_DIGEST_INSPECTOR_FORMATS,
  MCP_AGENT_RECIPES,
  MCP_CLIENT_CONFIGS,
  MCP_PLAYGROUND_CANONICAL_URL,
  MCP_PLAYGROUND_COPY,
  MCP_PLAYGROUND_MAX_ARGS_CHARS,
  MCP_TOOL_PRESETS,
  copyMcpTextSafe,
  executeAiDigestInspectorCall,
  executeMcpPlaygroundCall,
  formatAiDigestCurlSnippet,
  formatMcpCurlSnippet,
  formatPresetArgsJson,
  parseMcpArgumentsInput,
  resolveRecipeStepSelection,
  type AiDigestInspectorFormat,
  type McpAgentRecipeId,
  type McpClientConfigId,
  type McpOutputTab,
  type McpPlaygroundLocale,
  type McpToolPresetId,
  type ParsedAiDigestResponse,
  type ParsedMcpResponse,
} from './mcp-playground-config';

export interface McpPlaygroundClientProps {
  readonly locale: McpPlaygroundLocale;
}

type CopyTarget =
  'curl' | 'output' | 'config' | 'digest-curl' | 'digest-output';

const COPY_FEEDBACK_MS = 2000;
const DIGEST_LIMIT_OPTIONS: readonly number[] = [1, 3, 5, 10, 15, 20];

function handleTablistKeyDown<T extends string>(
  event: React.KeyboardEvent<HTMLButtonElement>,
  ids: readonly T[],
  currentId: T,
  onSelect: (nextId: T) => void,
  tabRefs: React.MutableRefObject<Partial<Record<T, HTMLButtonElement | null>>>
): void {
  const index = ids.indexOf(currentId);
  if (index === -1) return;
  let nextIndex: number | null = null;
  if (event.key === 'ArrowRight') {
    nextIndex = (index + 1) % ids.length;
  } else if (event.key === 'ArrowLeft') {
    nextIndex = (index - 1 + ids.length) % ids.length;
  } else if (event.key === 'Home') {
    nextIndex = 0;
  } else if (event.key === 'End') {
    nextIndex = ids.length - 1;
  }
  if (nextIndex === null) return;
  event.preventDefault();
  const nextId = ids[nextIndex]!;
  onSelect(nextId);
  const el = tabRefs.current[nextId];
  if (el) {
    el.focus();
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
}

export default function McpPlaygroundClient({
  locale,
}: McpPlaygroundClientProps) {
  const copy = MCP_PLAYGROUND_COPY[locale];
  const argsInputId = useId();
  const argsErrorId = useId();
  const outputTabPrefix = useId();
  const clientTabPrefix = useId();
  const digestFormatTabPrefix = useId();
  const digestLocaleId = useId();
  const digestLimitId = useId();

  const defaultPreset = MCP_TOOL_PRESETS[0]!;
  const [selectedPresetId, setSelectedPresetId] = useState<McpToolPresetId>(
    defaultPreset.id
  );
  const [activeRecipeId, setActiveRecipeId] = useState<McpAgentRecipeId | null>(
    null
  );
  const [activeRecipeStepIndex, setActiveRecipeStepIndex] = useState<
    number | null
  >(null);
  const [argsText, setArgsText] = useState<string>(() =>
    formatPresetArgsJson(defaultPreset, locale)
  );
  const [argsError, setArgsError] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [response, setResponse] = useState<ParsedMcpResponse | null>(null);
  const [outputTab, setOutputTab] = useState<McpOutputTab>('json');
  const [digestFormat, setDigestFormat] =
    useState<AiDigestInspectorFormat>('json');
  const [digestLocale, setDigestLocale] = useState<McpPlaygroundLocale>(locale);
  const [digestLimit, setDigestLimit] = useState<number>(
    AI_DIGEST_INSPECTOR_DEFAULT_LIMIT
  );
  const [digestLoading, setDigestLoading] = useState(false);
  const [digestResponse, setDigestResponse] =
    useState<ParsedAiDigestResponse | null>(null);
  const [selectedClientId, setSelectedClientId] =
    useState<McpClientConfigId>('antigravity');
  const [copyState, setCopyState] = useState<{
    target: CopyTarget;
    ok: boolean;
  } | null>(null);
  const [liveMessage, setLiveMessage] = useState('');

  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const digestAbortRef = useRef<AbortController | null>(null);
  const digestSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLiveMsgRef = useRef('');
  const mountedRef = useRef(true);
  const outputTabRefs = useRef<
    Partial<Record<McpOutputTab, HTMLButtonElement | null>>
  >({});
  const digestFormatTabRefs = useRef<
    Partial<Record<AiDigestInspectorFormat, HTMLButtonElement | null>>
  >({});
  const clientTabRefs = useRef<
    Partial<Record<McpClientConfigId, HTMLButtonElement | null>>
  >({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      digestAbortRef.current?.abort();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (liveTimerRef.current) clearTimeout(liveTimerRef.current);
    };
  }, []);

  const selectedPreset = useMemo(
    () =>
      MCP_TOOL_PRESETS.find((preset) => preset.id === selectedPresetId) ??
      defaultPreset,
    [selectedPresetId, defaultPreset]
  );

  const selectedClient = useMemo(
    () =>
      MCP_CLIENT_CONFIGS.find((cfg) => cfg.id === selectedClientId) ??
      MCP_CLIENT_CONFIGS[0]!,
    [selectedClientId]
  );

  const parsedArgsPreview = useMemo(
    () => parseMcpArgumentsInput(argsText, locale),
    [argsText, locale]
  );

  const curlSnippet = useMemo(
    () =>
      formatMcpCurlSnippet(
        selectedPreset.name,
        parsedArgsPreview.ok ? parsedArgsPreview.args : {},
        MCP_PLAYGROUND_CANONICAL_URL
      ),
    [selectedPreset.name, parsedArgsPreview]
  );

  const digestCurlSnippet = useMemo(
    () =>
      formatAiDigestCurlSnippet({
        format: digestFormat,
        locale: digestLocale,
        limit: digestLimit,
      }),
    [digestFormat, digestLocale, digestLimit]
  );

  const announce = (rawMessage: string) => {
    if (!mountedRef.current) return;
    if (liveTimerRef.current) clearTimeout(liveTimerRef.current);
    // Append a no-break space when identical so VoiceOver announces repeats.
    const next =
      rawMessage === lastLiveMsgRef.current
        ? `${rawMessage}\u00A0`
        : rawMessage;
    lastLiveMsgRef.current = next;
    setLiveMessage(next);
    liveTimerRef.current = setTimeout(() => {
      liveTimerRef.current = null;
      if (mountedRef.current) {
        setLiveMessage('');
      }
    }, COPY_FEEDBACK_MS);
  };

  const handleCopy = async (
    target: CopyTarget,
    text: string,
    successAnnouncement: string
  ) => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    const ok = await copyMcpTextSafe(text);
    if (!mountedRef.current) return;
    setCopyState({ target, ok });
    announce(ok ? successAnnouncement : copy.copyFailedLabel);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) {
        setCopyState(null);
      }
    }, COPY_FEEDBACK_MS);
  };

  const handleSelectPreset = (presetId: McpToolPresetId) => {
    const preset = MCP_TOOL_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    abortRef.current?.abort();
    abortRef.current = null;
    requestSeqRef.current += 1;
    setIsRunning(false);
    setSelectedPresetId(preset.id);
    setActiveRecipeId(null);
    setActiveRecipeStepIndex(null);
    setArgsText(formatPresetArgsJson(preset, locale));
    setArgsError(null);
    setResponse(null);
  };

  const handleLoadRecipeStep = (
    recipeId: McpAgentRecipeId,
    stepIndex: number
  ) => {
    const resolved = resolveRecipeStepSelection(recipeId, stepIndex, locale);
    if (!resolved) return;
    abortRef.current?.abort();
    abortRef.current = null;
    requestSeqRef.current += 1;
    setIsRunning(false);
    setSelectedPresetId(resolved.toolId);
    setActiveRecipeId(recipeId);
    setActiveRecipeStepIndex(stepIndex);
    setArgsText(resolved.argsText);
    setArgsError(null);
    setResponse(null);
    announce(
      `${copy.recipeLoadedAnnouncement} ${resolved.recipe.title[locale]} (${copy.recipeStepPrefix} ${stepIndex + 1}: ${resolved.step.toolId})`
    );
  };

  const handleCancelDigest = () => {
    digestAbortRef.current?.abort();
    digestAbortRef.current = null;
    digestSeqRef.current += 1;
    setDigestLoading(false);
  };

  const handleFetchDigest = async () => {
    digestAbortRef.current?.abort();
    const controller = new AbortController();
    digestAbortRef.current = controller;
    const seq = ++digestSeqRef.current;
    setDigestLoading(true);

    try {
      const outcome = await executeAiDigestInspectorCall({
        format: digestFormat,
        locale: digestLocale,
        limit: digestLimit,
        uiLocale: locale,
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        digestSeqRef.current !== seq ||
        outcome.errorKind === 'aborted'
      ) {
        return;
      }
      setDigestResponse(outcome);
      const statusText = outcome.ok
        ? copy.statusOk
        : (outcome.errorMessage ?? copy.statusError);
      announce(
        outcome.latencyMs !== null
          ? `ai-digest: ${statusText} (${outcome.latencyMs} ${copy.latencyUnitMs})`
          : `ai-digest: ${statusText}`
      );
    } finally {
      if (digestAbortRef.current === controller) {
        digestAbortRef.current = null;
      }
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        digestSeqRef.current === seq
      ) {
        setDigestLoading(false);
      }
    }
  };

  const handleResetArgs = () => {
    setArgsText(formatPresetArgsJson(selectedPreset, locale));
    setArgsError(null);
  };

  const handleCancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    requestSeqRef.current += 1;
    setIsRunning(false);
  };

  const handleRunTool = async () => {
    const parsed = parseMcpArgumentsInput(argsText, locale);
    if (!parsed.ok) {
      setArgsError(parsed.message);
      announce(parsed.message);
      return;
    }

    setArgsError(null);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;
    setIsRunning(true);

    try {
      const outcome = await executeMcpPlaygroundCall({
        toolName: selectedPreset.name,
        args: parsed.args,
        locale,
        requestId: seq,
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        requestSeqRef.current !== seq ||
        outcome.errorKind === 'aborted'
      ) {
        return;
      }
      setResponse(outcome);
      const statusText = outcome.isToolNotFound
        ? copy.statusToolNotFound
        : outcome.ok
          ? copy.statusOk
          : (outcome.errorMessage ?? copy.statusError);
      announce(
        outcome.latencyMs !== null
          ? `${selectedPreset.name}: ${statusText} (${outcome.latencyMs} ${copy.latencyUnitMs})`
          : `${selectedPreset.name}: ${statusText}`
      );
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        requestSeqRef.current === seq
      ) {
        setIsRunning(false);
      }
    }
  };

  const activeOutputText = useMemo(() => {
    if (!response) return '';
    return outputTab === 'markdown' ? response.markdown : response.rawJson;
  }, [response, outputTab]);

  const statusBadgeVariant = !response
    ? 'default'
    : response.isToolNotFound
      ? 'warning'
      : response.ok
        ? 'success'
        : response.errorKind === 'timeout' || response.errorKind === 'too_large'
          ? 'warning'
          : 'danger';

  const statusBadgeText = !response
    ? null
    : response.isToolNotFound
      ? copy.statusToolNotFound
      : response.errorKind === 'timeout'
        ? copy.statusTimeout
        : response.errorKind === 'too_large'
          ? copy.statusTooLarge
          : response.errorKind === 'network_error'
            ? copy.statusNetworkError
            : response.errorKind === 'invalid_json'
              ? copy.statusInvalidJson
              : response.ok
                ? `HTTP ${response.statusCode} - ${copy.statusOk}`
                : response.statusCode > 0
                  ? `HTTP ${response.statusCode} - ${copy.statusError}`
                  : copy.statusError;

  const digestStatusVariant = !digestResponse
    ? 'default'
    : digestResponse.ok
      ? 'success'
      : digestResponse.errorKind === 'timeout' ||
          digestResponse.errorKind === 'too_large'
        ? 'warning'
        : 'danger';

  const digestStatusText = !digestResponse
    ? null
    : digestResponse.errorKind === 'timeout'
      ? copy.statusTimeout
      : digestResponse.errorKind === 'too_large'
        ? copy.statusTooLarge
        : digestResponse.errorKind === 'network_error'
          ? copy.statusNetworkError
          : digestResponse.errorKind === 'invalid_json'
            ? copy.statusInvalidJson
            : digestResponse.errorKind === 'invalid_query'
              ? copy.digestInvalidQuery
              : digestResponse.ok
                ? `HTTP ${digestResponse.statusCode} - ${copy.statusOk}`
                : digestResponse.statusCode > 0
                  ? `HTTP ${digestResponse.statusCode} - ${copy.statusError}`
                  : copy.statusError;

  const outputTabIds: readonly McpOutputTab[] = ['json', 'markdown'];
  const clientTabIds: readonly McpClientConfigId[] = MCP_CLIENT_CONFIGS.map(
    (item) => item.id
  );

  return (
    <div className="space-y-[24px]">
      {/* Persistent polite live region kept outside buttons per WCAG/a11y guidance */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="mcp-playground-status"
      >
        {liveMessage}
      </div>

      {/* Live Tool Runner */}
      <Card className="overflow-hidden border-border-subtle bg-surface p-[16px] sm:p-[24px]">
        <div className="mb-[20px]">
          <Badge variant="brand" className="mb-[8px]">
            <RouteUiIcon name="terminal" aria-hidden="true" />
            <span>{copy.badge}</span>
          </Badge>
          <h2 className="mb-[6px]! text-[22px]! leading-tight! font-bold! text-fg-primary! sm:text-[24px]!">
            {copy.title}
          </h2>
          <p className="mb-[0px]! max-w-[780px] text-[14px] leading-[1.6]! text-fg-secondary! sm:text-[15px]">
            {copy.subtitle}
          </p>
        </div>

        {/* Preset Selector */}
        <div className="mb-[20px]">
          <div className="mb-[10px] text-[13px] font-semibold text-fg-primary">
            {copy.presetsLabel}
          </div>
          <div
            role="group"
            aria-label={copy.presetsLabel}
            className="grid grid-cols-1 gap-[8px] sm:grid-cols-2 lg:grid-cols-4"
          >
            {MCP_TOOL_PRESETS.map((preset) => {
              const isSelected = preset.id === selectedPreset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => handleSelectPreset(preset.id)}
                  className={cn(
                    'flex min-h-[44px] w-full flex-col items-start justify-start rounded-[10px] border-[1px] border-solid p-[12px] text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary',
                    isSelected
                      ? 'border-ink-primary bg-brand-bg/70 text-fg-primary'
                      : 'border-border-strong bg-elevated text-fg-primary hover:border-ink-primary/60 hover:bg-surface'
                  )}
                >
                  <span className="flex w-full items-center justify-between gap-[8px]">
                    <span className="text-[13px] font-semibold text-fg-primary">
                      {preset.label[locale]}
                    </span>
                    {preset.previewOnly ? (
                      <span className="shrink-0 rounded-[4px] border-[1px] border-solid border-status-warn-fg/30 bg-status-warn-bg px-[6px] py-[1px] text-[11px] font-semibold text-status-warn-fg">
                        {copy.previewTag}
                      </span>
                    ) : null}
                  </span>
                  <code className="mt-[2px] break-all font-mono text-[11px] text-ink-primary">
                    {preset.name}
                  </code>
                </button>
              );
            })}
          </div>
          <p className="mt-[8px] mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
            {selectedPreset.description[locale]}
          </p>
        </div>

        {/* Multi-step Agent Recipes */}
        <div
          className="mb-[20px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-elevated/60 p-[12px] sm:p-[16px]"
          data-testid="mcp-recipes"
        >
          <div className="mb-[8px] flex flex-wrap items-center gap-[6px]">
            <RouteUiIcon
              name="layers"
              aria-hidden="true"
              className="text-ink-primary"
            />
            <span className="text-[13px] font-semibold text-fg-primary">
              {copy.recipesLabel}
            </span>
          </div>
          <p className="mb-[10px]! text-[12px] leading-[1.5]! text-fg-secondary!">
            {copy.recipesHint}
          </p>
          <div className="grid grid-cols-1 gap-[10px] lg:grid-cols-3">
            {MCP_AGENT_RECIPES.map((recipe) => {
              const isRecipeActive = activeRecipeId === recipe.id;
              return (
                <div
                  key={recipe.id}
                  className={cn(
                    'flex min-w-0 flex-col justify-between rounded-[10px] border-[1px] border-solid p-[10px] transition-colors',
                    isRecipeActive
                      ? 'border-ink-primary bg-brand-bg/40'
                      : 'border-border-strong bg-surface'
                  )}
                >
                  <div>
                    <div className="text-[13px] font-semibold text-fg-primary">
                      {recipe.title[locale]}
                    </div>
                    <p className="mt-[4px] mb-[10px]! text-[12px] leading-[1.45]! text-fg-secondary!">
                      {recipe.description[locale]}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-[6px]">
                    {recipe.steps.map((step, stepIndex) => {
                      const isStepActive =
                        isRecipeActive && activeRecipeStepIndex === stepIndex;
                      return (
                        <React.Fragment key={step.id}>
                          {stepIndex > 0 ? (
                            <RouteUiIcon
                              name="arrowRight"
                              aria-hidden="true"
                              className="shrink-0 text-fg-secondary"
                            />
                          ) : null}
                          <button
                            type="button"
                            aria-pressed={isStepActive}
                            onClick={() =>
                              handleLoadRecipeStep(recipe.id, stepIndex)
                            }
                            className={cn(
                              'inline-flex min-h-[44px] w-full min-w-0 max-w-full flex-1 flex-col items-start justify-center rounded-[8px] border-[1px] border-solid px-[10px] py-[6px] text-left text-[12px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary sm:w-auto sm:flex-initial',
                              isStepActive
                                ? 'border-ink-primary bg-ink-primary text-surface'
                                : 'border-border-strong bg-elevated text-fg-primary hover:border-ink-primary/60'
                            )}
                          >
                            <span className="max-w-full truncate font-semibold">
                              {copy.recipeStepPrefix} {stepIndex + 1}:{' '}
                              {step.label[locale]}
                            </span>
                            <code
                              className={cn(
                                'break-all font-mono text-[10px]',
                                isStepActive
                                  ? 'text-surface/90'
                                  : 'text-ink-primary'
                              )}
                            >
                              {step.toolId}
                            </code>
                          </button>
                        </React.Fragment>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Arguments + Run Controls */}
        <div className="mb-[20px] grid grid-cols-1 gap-[16px] lg:grid-cols-12">
          <div className="lg:col-span-7">
            <div className="mb-[6px] flex flex-wrap items-center justify-between gap-[8px]">
              <label
                htmlFor={argsInputId}
                className="text-[13px] font-semibold text-fg-primary"
              >
                {copy.argsLabel}
              </label>
              <button
                type="button"
                onClick={handleResetArgs}
                className="inline-flex min-h-[44px] items-center gap-[6px] rounded-[6px] px-[10px] text-[12px] font-medium text-fg-secondary hover:bg-elevated hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary sm:min-h-[32px]"
              >
                <RouteUiIcon name="arrowCounterclockwise" aria-hidden="true" />
                <span>{copy.resetArgsButton}</span>
              </button>
            </div>
            <textarea
              id={argsInputId}
              value={argsText}
              onChange={(event) => {
                setArgsText(event.target.value);
                if (argsError) setArgsError(null);
              }}
              maxLength={MCP_PLAYGROUND_MAX_ARGS_CHARS}
              spellCheck={false}
              rows={6}
              aria-invalid={argsError ? true : undefined}
              aria-describedby={argsError ? argsErrorId : undefined}
              className={cn(
                'w-full resize-y rounded-[10px] border-[1px] border-solid bg-elevated p-[12px] font-mono text-[13px] leading-[1.5] text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary',
                argsError ? 'border-status-bad-fg' : 'border-border-strong'
              )}
            />
            {argsError ? (
              <p
                id={argsErrorId}
                role="alert"
                className="mt-[6px] mb-[0px]! text-[13px] font-medium text-status-bad-fg"
              >
                {argsError}
              </p>
            ) : (
              <p className="mt-[6px] mb-[0px]! text-[12px] text-fg-secondary">
                {copy.argsHint}
              </p>
            )}

            <div className="mt-[12px] flex flex-wrap items-center gap-[8px]">
              <Button
                type="button"
                variant="primary"
                onClick={handleRunTool}
                disabled={isRunning}
                className="min-h-[44px] min-w-[140px]"
              >
                <RouteUiIcon name="playFill" aria-hidden="true" />
                <span>{isRunning ? copy.runningButton : copy.runButton}</span>
              </Button>
              {isRunning ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleCancel}
                  className="min-h-[44px]"
                >
                  <RouteUiIcon name="xCircle" aria-hidden="true" />
                  <span>{copy.cancelButton}</span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  handleCopy('curl', curlSnippet, copy.copiedCurlAnnouncement)
                }
                aria-label={copy.copyCurlAriaLabel}
                className="min-h-[44px]"
              >
                {copyState?.target === 'curl' && copyState.ok ? (
                  <RouteUiIcon name="check2" aria-hidden="true" />
                ) : (
                  <RouteUiIcon name="clipboard" aria-hidden="true" />
                )}
                <span>
                  {copyState?.target === 'curl'
                    ? copyState.ok
                      ? copy.copiedLabel
                      : copy.copyFailedLabel
                    : copy.copyCurlButton}
                </span>
              </Button>
            </div>
          </div>

          {/* Live cURL Preview */}
          <div className="min-w-0 lg:col-span-5">
            <div className="mb-[6px] flex min-h-[44px] items-center text-[13px] font-semibold text-fg-primary sm:min-h-[32px]">
              <span>cURL (Streamable HTTP)</span>
            </div>
            <pre
              role="region"
              aria-label={copy.copyCurlAriaLabel}
              // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable code region requires keyboard focusability
              tabIndex={0}
              className="m-0 max-h-[220px] w-full overflow-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[12px] font-mono text-[12px] leading-[1.5] whitespace-pre-wrap break-all text-ink-warning focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
            >
              <code>{curlSnippet}</code>
            </pre>
          </div>
        </div>

        {/* Response Viewer */}
        <div className="border-t-[1px] border-solid border-border-subtle pt-[20px]">
          <div className="mb-[12px] flex flex-wrap items-center justify-between gap-[10px]">
            <div className="flex flex-wrap items-center gap-[8px]">
              <h3 className="m-0 text-[15px]! font-bold! text-fg-primary!">
                {copy.responseHeading}
              </h3>
              {statusBadgeText ? (
                <Badge variant={statusBadgeVariant}>{statusBadgeText}</Badge>
              ) : null}
              {response?.latencyMs !== null &&
              response?.latencyMs !== undefined ? (
                <Badge variant="default">
                  {response.latencyMs} {copy.latencyUnitMs}
                </Badge>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-[8px]">
              <div
                role="tablist"
                aria-label={copy.outputTabsAriaLabel}
                className="flex flex-nowrap overflow-x-auto border-b-[1px] border-solid border-border-subtle"
              >
                {outputTabIds.map((tabId) => {
                  const isActive = outputTab === tabId;
                  const label =
                    tabId === 'json' ? copy.tabJson : copy.tabMarkdown;
                  return (
                    <button
                      key={tabId}
                      ref={(el) => {
                        outputTabRefs.current[tabId] = el;
                      }}
                      id={`${outputTabPrefix}-tab-${tabId}`}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      tabIndex={isActive ? 0 : -1}
                      onClick={() => setOutputTab(tabId)}
                      onKeyDown={(event) =>
                        handleTablistKeyDown(
                          event,
                          outputTabIds,
                          tabId,
                          setOutputTab,
                          outputTabRefs
                        )
                      }
                      className={cn(
                        'relative min-h-[44px] shrink-0 whitespace-nowrap px-[14px] text-[13px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ink-primary',
                        isActive
                          ? 'text-ink-primary after:absolute after:inset-x-0 after:bottom-0 after:border-b-[3px] after:border-solid after:border-ink-primary after:content-[""]'
                          : 'text-fg-secondary hover:text-fg-primary'
                      )}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>

              {response && activeOutputText ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() =>
                    handleCopy(
                      'output',
                      activeOutputText,
                      copy.copiedOutputAnnouncement
                    )
                  }
                  aria-label={copy.copyOutputAriaLabel}
                  className="min-h-[44px]"
                >
                  {copyState?.target === 'output' && copyState.ok ? (
                    <RouteUiIcon name="check2" aria-hidden="true" />
                  ) : (
                    <RouteUiIcon name="clipboard" aria-hidden="true" />
                  )}
                  <span>
                    {copyState?.target === 'output'
                      ? copyState.ok
                        ? copy.copiedLabel
                        : copy.copyFailedLabel
                      : copy.copyOutputButton}
                  </span>
                </Button>
              ) : null}
            </div>
          </div>

          {response?.isToolNotFound ? (
            <div
              role="note"
              className="mb-[12px] flex items-start gap-[10px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg p-[12px] text-[13px] text-status-warn-fg"
            >
              <RouteUiIcon
                name="exclamationTriangle"
                aria-hidden="true"
                className="mt-[2px] shrink-0"
              />
              <div>
                <div className="font-semibold">{copy.toolNotFoundTitle}</div>
                <p className="mt-[2px] mb-[0px]!">{copy.toolNotFoundBody}</p>
              </div>
            </div>
          ) : null}

          {response?.truncated ? (
            <div
              role="note"
              className="mb-[12px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg p-[12px] text-[13px] font-medium text-status-warn-fg"
            >
              {copy.truncatedNotice}
            </div>
          ) : null}

          <div
            role="tabpanel"
            aria-labelledby={`${outputTabPrefix}-tab-${outputTab}`}
            tabIndex={response ? -1 : 0}
          >
            {response ? (
              <pre
                role="region"
                aria-label={copy.responseHeading}
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable code region requires keyboard focusability
                tabIndex={0}
                className={cn(
                  'm-0 max-h-[460px] w-full overflow-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] font-mono text-[12px] leading-[1.55] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary sm:text-[13px]',
                  outputTab === 'markdown'
                    ? 'whitespace-pre-wrap break-words text-fg-primary'
                    : 'whitespace-pre text-ink-info'
                )}
              >
                <code>{activeOutputText}</code>
              </pre>
            ) : (
              <div className="rounded-[10px] border-[1px] border-dashed border-border-strong bg-elevated p-[24px] text-center">
                <div className="text-[14px] font-semibold text-fg-primary">
                  {copy.emptyStateTitle}
                </div>
                <p className="mx-auto mt-[6px] mb-[0px]! max-w-[540px] text-[13px] leading-[1.5]! text-fg-secondary!">
                  {copy.emptyStateBody}
                </p>
              </div>
            )}
          </div>
        </div>
      </Card>

      {/* Inline Developer RAG Inspector (/api/v1/rate/ai-digest) */}
      <Card
        id="ai-digest-inspector"
        data-testid="ai-digest-inspector"
        className="overflow-hidden border-border-subtle bg-surface p-[16px] sm:p-[24px]"
      >
        <div className="mb-[16px]">
          <Badge variant="info" className="mb-[8px]">
            <RouteUiIcon name="databaseCheck" aria-hidden="true" />
            <span>{copy.digestBadge}</span>
          </Badge>
          <h2 className="mb-[6px]! text-[20px]! leading-tight! font-bold! text-fg-primary! sm:text-[22px]!">
            {copy.digestTitle}
          </h2>
          <p className="mb-[0px]! max-w-[780px] text-[14px] leading-[1.6]! text-fg-secondary!">
            {copy.digestSubtitle}
          </p>
        </div>

        <div className="mb-[16px] grid grid-cols-1 gap-[16px] lg:grid-cols-12">
          <div className="min-w-0 lg:col-span-7">
            <div className="mb-[12px] flex flex-wrap items-end gap-[12px]">
              <div>
                <div
                  role="tablist"
                  aria-label={copy.digestFormatAriaLabel}
                  className="flex flex-nowrap overflow-x-auto border-b-[1px] border-solid border-border-subtle"
                >
                  {AI_DIGEST_INSPECTOR_FORMATS.map((fmt) => {
                    const isActive = digestFormat === fmt;
                    const label =
                      fmt === 'json' ? copy.tabJson : copy.tabMarkdown;
                    return (
                      <button
                        key={fmt}
                        ref={(el) => {
                          digestFormatTabRefs.current[fmt] = el;
                        }}
                        id={`${digestFormatTabPrefix}-tab-${fmt}`}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        tabIndex={isActive ? 0 : -1}
                        onClick={() => setDigestFormat(fmt)}
                        onKeyDown={(event) =>
                          handleTablistKeyDown(
                            event,
                            AI_DIGEST_INSPECTOR_FORMATS,
                            fmt,
                            setDigestFormat,
                            digestFormatTabRefs
                          )
                        }
                        className={cn(
                          'relative min-h-[44px] shrink-0 whitespace-nowrap px-[14px] text-[13px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ink-primary',
                          isActive
                            ? 'text-ink-primary after:absolute after:inset-x-0 after:bottom-0 after:border-b-[3px] after:border-solid after:border-ink-primary after:content-[""]'
                            : 'text-fg-secondary hover:text-fg-primary'
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-[4px]">
                <label
                  htmlFor={digestLocaleId}
                  className="text-[12px] font-semibold text-fg-secondary"
                >
                  {copy.digestLocaleLabel}
                </label>
                <select
                  id={digestLocaleId}
                  aria-label={copy.digestLocaleAriaLabel}
                  value={digestLocale}
                  onChange={(event) =>
                    setDigestLocale(event.target.value === 'en' ? 'en' : 'vi')
                  }
                  className="min-h-[44px] rounded-[8px] border-[1px] border-solid border-border-strong bg-elevated px-[10px] text-[13px] font-medium text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                >
                  <option value="vi">vi</option>
                  <option value="en">en</option>
                </select>
              </div>

              <div className="flex flex-col gap-[4px]">
                <label
                  htmlFor={digestLimitId}
                  className="text-[12px] font-semibold text-fg-secondary"
                >
                  {copy.digestLimitLabel}
                </label>
                <select
                  id={digestLimitId}
                  aria-label={copy.digestLimitAriaLabel}
                  value={digestLimit}
                  onChange={(event) => {
                    const next = Number.parseInt(event.target.value, 10);
                    if (Number.isInteger(next) && next >= 1 && next <= 20) {
                      setDigestLimit(next);
                    }
                  }}
                  className="min-h-[44px] rounded-[8px] border-[1px] border-solid border-border-strong bg-elevated px-[10px] text-[13px] font-medium text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                >
                  {DIGEST_LIMIT_OPTIONS.map((num) => (
                    <option key={num} value={num}>
                      {num}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-[8px]">
              <Button
                type="button"
                variant="primary"
                onClick={handleFetchDigest}
                disabled={digestLoading}
                className="min-h-[44px] min-w-[140px]"
              >
                <RouteUiIcon name="playFill" aria-hidden="true" />
                <span>
                  {digestLoading
                    ? copy.digestRunningButton
                    : copy.digestRunButton}
                </span>
              </Button>
              {digestLoading ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleCancelDigest}
                  className="min-h-[44px]"
                >
                  <RouteUiIcon name="xCircle" aria-hidden="true" />
                  <span>{copy.digestCancelButton}</span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  handleCopy(
                    'digest-curl',
                    digestCurlSnippet,
                    copy.digestCopiedCurlAnnouncement
                  )
                }
                aria-label={copy.digestCopyCurlAriaLabel}
                className="min-h-[44px]"
              >
                {copyState?.target === 'digest-curl' && copyState.ok ? (
                  <RouteUiIcon name="check2" aria-hidden="true" />
                ) : (
                  <RouteUiIcon name="clipboard" aria-hidden="true" />
                )}
                <span>
                  {copyState?.target === 'digest-curl'
                    ? copyState.ok
                      ? copy.copiedLabel
                      : copy.copyFailedLabel
                    : copy.digestCopyCurlButton}
                </span>
              </Button>
            </div>
          </div>

          <div className="min-w-0 lg:col-span-5">
            <div className="mb-[6px] flex min-h-[24px] items-center text-[13px] font-semibold text-fg-primary">
              <span>cURL (GET)</span>
            </div>
            <pre
              role="region"
              aria-label={copy.digestCopyCurlAriaLabel}
              // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable code region requires keyboard focusability
              tabIndex={0}
              className="m-0 max-h-[140px] w-full overflow-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[12px] font-mono text-[12px] leading-[1.5] whitespace-pre-wrap break-all text-ink-warning focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
            >
              <code>{digestCurlSnippet}</code>
            </pre>
          </div>
        </div>

        <div className="border-t-[1px] border-solid border-border-subtle pt-[16px]">
          <div className="mb-[10px] flex flex-wrap items-center justify-between gap-[10px]">
            <div className="flex flex-wrap items-center gap-[8px]">
              <h3 className="m-0 text-[15px]! font-bold! text-fg-primary!">
                {copy.responseHeading}
              </h3>
              {digestStatusText ? (
                <Badge variant={digestStatusVariant}>{digestStatusText}</Badge>
              ) : null}
              {digestResponse?.latencyMs !== null &&
              digestResponse?.latencyMs !== undefined ? (
                <Badge variant="default">
                  {digestResponse.latencyMs} {copy.latencyUnitMs}
                </Badge>
              ) : null}
              {digestResponse?.freshness ? (
                <Badge variant="default">
                  {copy.digestFreshnessLabel}: {digestResponse.freshness}
                </Badge>
              ) : null}
            </div>

            {digestResponse && digestResponse.output ? (
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  handleCopy(
                    'digest-output',
                    digestResponse.output,
                    copy.digestCopiedOutputAnnouncement
                  )
                }
                aria-label={copy.digestCopyOutputAriaLabel}
                className="min-h-[44px]"
              >
                {copyState?.target === 'digest-output' && copyState.ok ? (
                  <RouteUiIcon name="check2" aria-hidden="true" />
                ) : (
                  <RouteUiIcon name="clipboard" aria-hidden="true" />
                )}
                <span>
                  {copyState?.target === 'digest-output'
                    ? copyState.ok
                      ? copy.copiedLabel
                      : copy.copyFailedLabel
                    : copy.digestCopyOutputButton}
                </span>
              </Button>
            ) : null}
          </div>

          {digestResponse?.truncated ? (
            <div
              role="note"
              className="mb-[12px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg p-[12px] text-[13px] font-medium text-status-warn-fg"
            >
              {copy.digestTruncatedNotice}
            </div>
          ) : null}

          <div
            role="tabpanel"
            aria-labelledby={`${digestFormatTabPrefix}-tab-${digestFormat}`}
          >
            {digestResponse ? (
              <pre
                role="region"
                aria-label={copy.digestTitle}
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable code region requires keyboard focusability
                tabIndex={0}
                className={cn(
                  'm-0 max-h-[420px] w-full overflow-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] font-mono text-[12px] leading-[1.55] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary sm:text-[13px]',
                  digestResponse.format === 'markdown'
                    ? 'whitespace-pre-wrap break-words text-fg-primary'
                    : 'whitespace-pre text-ink-info'
                )}
              >
                <code>{digestResponse.output}</code>
              </pre>
            ) : (
              <div className="rounded-[10px] border-[1px] border-dashed border-border-strong bg-elevated p-[20px] text-center">
                <div className="text-[14px] font-semibold text-fg-primary">
                  {copy.digestEmptyTitle}
                </div>
                <p className="mx-auto mt-[6px] mb-[0px]! max-w-[540px] text-[13px] leading-[1.5]! text-fg-secondary!">
                  {copy.digestEmptyBody}
                </p>
              </div>
            )}
          </div>
        </div>
      </Card>

      {/* 5-Client Config Switcher */}
      <Card className="overflow-hidden border-border-subtle bg-surface p-[16px] sm:p-[24px]">
        <div className="mb-[16px]">
          <Badge variant="info" className="mb-[8px]">
            <RouteUiIcon name="codeSlash" aria-hidden="true" />
            <span>{copy.clientsBadge}</span>
          </Badge>
          <h2 className="mb-[6px]! text-[20px]! leading-tight! font-bold! text-fg-primary! sm:text-[22px]!">
            {copy.clientsTitle}
          </h2>
          <p className="mb-[0px]! max-w-[780px] text-[14px] leading-[1.6]! text-fg-secondary!">
            {copy.clientsSubtitle}
          </p>
        </div>

        <div
          role="tablist"
          aria-label={copy.clientsTabsAriaLabel}
          className="mb-[16px] flex flex-nowrap gap-[4px] overflow-x-auto border-b-[1px] border-solid border-border-subtle"
        >
          {MCP_CLIENT_CONFIGS.map((client) => {
            const isActive = client.id === selectedClient.id;
            return (
              <button
                key={client.id}
                ref={(el) => {
                  clientTabRefs.current[client.id] = el;
                }}
                id={`${clientTabPrefix}-tab-${client.id}`}
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                onClick={() => setSelectedClientId(client.id)}
                onKeyDown={(event) =>
                  handleTablistKeyDown(
                    event,
                    clientTabIds,
                    client.id,
                    setSelectedClientId,
                    clientTabRefs
                  )
                }
                className={cn(
                  'relative min-h-[44px] shrink-0 whitespace-nowrap px-[14px] text-[13px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ink-primary',
                  isActive
                    ? 'text-ink-primary after:absolute after:inset-x-0 after:bottom-0 after:border-b-[3px] after:border-solid after:border-ink-primary after:content-[""]'
                    : 'text-fg-secondary hover:text-fg-primary'
                )}
              >
                {client.label}
              </button>
            );
          })}
        </div>

        <div
          role="tabpanel"
          aria-labelledby={`${clientTabPrefix}-tab-${selectedClient.id}`}
        >
          <div className="mb-[10px] flex flex-wrap items-center justify-between gap-[10px]">
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-fg-primary">
                {copy.configPathLabel}:{' '}
                <code className="break-all font-mono text-ink-primary">
                  {selectedClient.filename}
                </code>
              </div>
              <p className="mt-[2px] mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
                {selectedClient.description[locale]}
              </p>
            </div>

            <Button
              type="button"
              variant="outline"
              onClick={() =>
                handleCopy(
                  'config',
                  selectedClient.snippet,
                  copy.copiedConfigAnnouncement
                )
              }
              aria-label={`${copy.copyConfigAriaPrefix} ${selectedClient.label}`}
              className="min-h-[44px] shrink-0"
            >
              {copyState?.target === 'config' && copyState.ok ? (
                <RouteUiIcon name="check2" aria-hidden="true" />
              ) : (
                <RouteUiIcon name="clipboard" aria-hidden="true" />
              )}
              <span>
                {copyState?.target === 'config'
                  ? copyState.ok
                    ? copy.copiedLabel
                    : copy.copyFailedLabel
                  : copy.copyConfigButton}
              </span>
            </Button>
          </div>

          <pre
            role="region"
            aria-label={`${selectedClient.label} (${selectedClient.filename})`}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable code region requires keyboard focusability
            tabIndex={0}
            className="m-0 max-h-[300px] w-full overflow-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] font-mono text-[12px] leading-[1.55] whitespace-pre text-ink-info focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary sm:text-[13px]"
          >
            <code>{selectedClient.snippet}</code>
          </pre>

          <div className="mt-[10px] flex flex-wrap items-center gap-[12px] text-[12px] text-fg-secondary">
            <span>
              {copy.endpointLabel}:{' '}
              <code className="font-mono text-fg-primary">
                {MCP_PLAYGROUND_CANONICAL_URL}
              </code>
            </span>
            <span className="font-medium text-ink-success">
              {copy.noAuthNote}
            </span>
          </div>
        </div>
      </Card>
    </div>
  );
}
