'use client';

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import {
  AI_DIGEST_INSPECTOR_CATEGORIES,
  AI_DIGEST_INSPECTOR_DEFAULT_LIMIT,
  AI_DIGEST_INSPECTOR_FORMATS,
  MCP_AGENT_RECIPES,
  MCP_CLIENT_CONFIGS,
  MCP_COMPLETION_MAX_QUERY_LENGTH,
  MCP_PLAYGROUND_CANONICAL_URL,
  MCP_PLAYGROUND_COPY,
  MCP_PLAYGROUND_MAX_ARGS_CHARS,
  MCP_PLAYGROUND_MODES,
  MCP_RESOURCE_URI_MAX_LENGTH,
  MCP_TOOL_PRESETS,
  MCP_TOOL_PRESET_GROUPS,
  applyPromptArgCompletion,
  applyResourceTemplateCompletion,
  buildDefaultPromptArgs,
  buildExecutablePromptArgs,
  buildPromptCompletionContextArgs,
  computeResourceUriTransition,
  copyMcpTextSafe,
  doesAiDigestResponseMatchParams,
  executeAiDigestInspectorCall,
  executeMcpCompleteCall,
  executeMcpPlaygroundCall,
  executeMcpPromptGetCall,
  executeMcpPromptsListCall,
  executeMcpResourceReadCall,
  executeMcpResourceTemplatesListCall,
  executeMcpResourcesListCall,
  formatAiDigestCurlSnippet,
  formatMcpCompleteCurlSnippet,
  formatMcpCurlSnippet,
  formatMcpPromptGetCurlSnippet,
  formatMcpResourceReadCurlSnippet,
  formatPresetArgsJson,
  parseMcpArgumentsInput,
  resolveRecipeStepSelection,
  resolveSelectedResourceTemplate,
  serializePromptCompletionContextKey,
  validateMcpResourceUriInput,
  type AiDigestInspectorFormat,
  type McpAgentRecipeId,
  type McpClientConfigId,
  type McpCompletionResult,
  type McpListedPrompt,
  type McpListedResource,
  type McpListedResourceTemplate,
  type McpOutputTab,
  type McpPlaygroundLocale,
  type McpPlaygroundMode,
  type McpToolPresetId,
  type ParsedAiDigestResponse,
  type ParsedMcpResponse,
} from './mcp-playground-config';

export interface McpPlaygroundClientProps {
  readonly locale: McpPlaygroundLocale;
}

type CopyTarget =
  | 'curl'
  | 'output'
  | 'prompt-curl'
  | 'prompt-output'
  | 'prompt-completion-curl'
  | 'resource-curl'
  | 'resource-output'
  | 'resource-completion-curl'
  | 'config'
  | 'digest-curl'
  | 'digest-output';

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
  const modeTabPrefix = useId();
  const argsInputId = useId();
  const argsErrorId = useId();
  const outputTabPrefix = useId();
  const promptArgsInputId = useId();
  const promptArgsErrorId = useId();
  const promptOutputTabPrefix = useId();
  const promptCompletionArgId = useId();
  const promptCompletionQueryId = useId();
  const resourceUriInputId = useId();
  const resourceUriErrorId = useId();
  const resourceOutputTabPrefix = useId();
  const resourceCompletionArgId = useId();
  const resourceCompletionQueryId = useId();
  const clientTabPrefix = useId();
  const digestFormatTabPrefix = useId();
  const digestLocaleId = useId();
  const digestCategoryId = useId();
  const digestLimitId = useId();

  const defaultPreset = MCP_TOOL_PRESETS[0]!;
  const [activeMode, setActiveMode] = useState<McpPlaygroundMode>('tools');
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

  // Dynamic Prompts tester state
  const [promptsList, setPromptsList] = useState<readonly McpListedPrompt[]>(
    []
  );
  const [promptsListLoaded, setPromptsListLoaded] = useState(false);
  const [promptsListLoading, setPromptsListLoading] = useState(false);
  const [promptsListError, setPromptsListError] = useState<string | null>(null);
  const [selectedPromptName, setSelectedPromptName] = useState<string>('');
  const [promptArgsText, setPromptArgsText] = useState<string>('{}');
  const [promptArgsError, setPromptArgsError] = useState<string | null>(null);
  const [promptRunning, setPromptRunning] = useState(false);
  const [promptResponse, setPromptResponse] =
    useState<ParsedMcpResponse | null>(null);
  const [promptOutputTab, setPromptOutputTab] = useState<McpOutputTab>('json');
  const [promptCompleteArgName, setPromptCompleteArgName] =
    useState<string>('');
  const [promptCompleteQuery, setPromptCompleteQuery] = useState<string>('');
  const [promptCompleteLoading, setPromptCompleteLoading] = useState(false);
  const [promptCompleteResult, setPromptCompleteResult] =
    useState<McpCompletionResult | null>(null);

  // Dynamic Resources tester state
  const [resourcesList, setResourcesList] = useState<
    readonly McpListedResource[]
  >([]);
  const [resourceTemplates, setResourceTemplates] = useState<
    readonly McpListedResourceTemplate[]
  >([]);
  const [resourcesListLoaded, setResourcesListLoaded] = useState(false);
  const [resourcesListLoading, setResourcesListLoading] = useState(false);
  const [resourcesListError, setResourcesListError] = useState<string | null>(
    null
  );
  const [resourceUri, setResourceUri] = useState<string>('rate://llms.txt');
  const [resourceUriError, setResourceUriError] = useState<string | null>(null);
  const [resourceRunning, setResourceRunning] = useState(false);
  const [resourceResponse, setResourceResponse] =
    useState<ParsedMcpResponse | null>(null);
  const [resourceOutputTab, setResourceOutputTab] =
    useState<McpOutputTab>('json');
  const [selectedResourceTemplateUri, setSelectedResourceTemplateUri] =
    useState<string | null>(null);
  const [resourceCompleteArgName, setResourceCompleteArgName] =
    useState<string>('');
  const [resourceCompleteQuery, setResourceCompleteQuery] = useState<
    string | null
  >(null);
  const [resourceCompleteLoading, setResourceCompleteLoading] = useState(false);
  const [resourceCompleteResult, setResourceCompleteResult] = useState<{
    readonly templateUri: string;
    readonly placeholder: string;
    readonly result: McpCompletionResult;
  } | null>(null);

  const [digestFormat, setDigestFormat] =
    useState<AiDigestInspectorFormat>('json');
  const [digestLocale, setDigestLocale] = useState<McpPlaygroundLocale>(locale);
  const [digestCategory, setDigestCategory] = useState<string>('');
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
  const promptsListAbortRef = useRef<AbortController | null>(null);
  const promptsListSeqRef = useRef(0);
  const selectedPromptNameRef = useRef('');
  const promptRunAbortRef = useRef<AbortController | null>(null);
  const promptRunSeqRef = useRef(0);
  const promptCompleteAbortRef = useRef<AbortController | null>(null);
  const promptCompleteSeqRef = useRef(0);
  const resourcesListAbortRef = useRef<AbortController | null>(null);
  const resourcesListSeqRef = useRef(0);
  const resourceRunAbortRef = useRef<AbortController | null>(null);
  const resourceRunSeqRef = useRef(0);
  const resourceCompleteAbortRef = useRef<AbortController | null>(null);
  const resourceCompleteSeqRef = useRef(0);
  const digestAbortRef = useRef<AbortController | null>(null);
  const digestSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLiveMsgRef = useRef('');
  const mountedRef = useRef(true);
  const modeTabRefs = useRef<
    Partial<Record<McpPlaygroundMode, HTMLButtonElement | null>>
  >({});
  const outputTabRefs = useRef<
    Partial<Record<McpOutputTab, HTMLButtonElement | null>>
  >({});
  const promptOutputTabRefs = useRef<
    Partial<Record<McpOutputTab, HTMLButtonElement | null>>
  >({});
  const resourceOutputTabRefs = useRef<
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
      promptsListAbortRef.current?.abort();
      promptRunAbortRef.current?.abort();
      promptCompleteAbortRef.current?.abort();
      resourcesListAbortRef.current?.abort();
      resourceRunAbortRef.current?.abort();
      resourceCompleteAbortRef.current?.abort();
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

  const groupedPresets = useMemo(
    () =>
      MCP_TOOL_PRESET_GROUPS.map((group) => ({
        group,
        presets: MCP_TOOL_PRESETS.filter((preset) => preset.group === group.id),
      })),
    []
  );

  const selectedPrompt = useMemo(
    () =>
      promptsList.find((item) => item.name === selectedPromptName) ??
      promptsList[0] ??
      null,
    [promptsList, selectedPromptName]
  );

  const activePromptCompleteArgName = useMemo(() => {
    if (!selectedPrompt || selectedPrompt.arguments.length === 0) return '';
    if (
      promptCompleteArgName &&
      selectedPrompt.arguments.some((a) => a.name === promptCompleteArgName)
    ) {
      return promptCompleteArgName;
    }
    return (
      selectedPrompt.arguments.find((a) => a.name !== 'locale')?.name ??
      selectedPrompt.arguments[0]!.name
    );
  }, [selectedPrompt, promptCompleteArgName]);

  const promptCompletionContextArgs = useMemo(
    () =>
      buildPromptCompletionContextArgs(
        promptArgsText,
        activePromptCompleteArgName,
        locale
      ),
    [promptArgsText, activePromptCompleteArgName, locale]
  );

  const promptCompletionContextEntries = useMemo(
    () => Object.entries(promptCompletionContextArgs),
    [promptCompletionContextArgs]
  );

  const promptCompletionContextKey = useMemo(
    () => serializePromptCompletionContextKey(promptCompletionContextArgs),
    [promptCompletionContextArgs]
  );

  const prevPromptCompletionContextKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (prevPromptCompletionContextKeyRef.current === null) {
      prevPromptCompletionContextKeyRef.current = promptCompletionContextKey;
      return;
    }
    if (
      prevPromptCompletionContextKeyRef.current === promptCompletionContextKey
    ) {
      return;
    }
    prevPromptCompletionContextKeyRef.current = promptCompletionContextKey;
    promptCompleteAbortRef.current?.abort();
    promptCompleteAbortRef.current = null;
    promptCompleteSeqRef.current += 1;
    setPromptCompleteLoading(false);
    setPromptCompleteResult(null);
  }, [promptCompletionContextKey]);

  const promptCompleteCurlSnippet = useMemo(() => {
    if (!selectedPrompt || !activePromptCompleteArgName) return '';
    return formatMcpCompleteCurlSnippet({
      ref: { type: 'ref/prompt', name: selectedPrompt.name },
      argumentName: activePromptCompleteArgName,
      value: promptCompleteQuery,
      contextArgs: promptCompletionContextArgs,
      endpointUrl: MCP_PLAYGROUND_CANONICAL_URL,
    });
  }, [
    selectedPrompt,
    activePromptCompleteArgName,
    promptCompleteQuery,
    promptCompletionContextArgs,
  ]);

  const resolvedResourceTemplate = useMemo(
    () =>
      resolveSelectedResourceTemplate(
        resourceTemplates,
        resourceUri,
        selectedResourceTemplateUri,
        resourceCompleteArgName || null
      ),
    [
      resourceTemplates,
      resourceUri,
      selectedResourceTemplateUri,
      resourceCompleteArgName,
    ]
  );

  const effectiveResourceCompleteQuery =
    resourceCompleteQuery ?? resolvedResourceTemplate?.queryValue ?? '';

  const activeResourceCompleteResult = useMemo(() => {
    if (!resourceCompleteResult || !resolvedResourceTemplate) return null;
    if (
      resourceCompleteResult.templateUri !==
        resolvedResourceTemplate.template.uriTemplate ||
      resourceCompleteResult.placeholder !==
        resolvedResourceTemplate.placeholder
    ) {
      return null;
    }
    return resourceCompleteResult.result;
  }, [resourceCompleteResult, resolvedResourceTemplate]);

  const resourceCompleteCurlSnippet = useMemo(() => {
    if (!resolvedResourceTemplate) return '';
    return formatMcpCompleteCurlSnippet({
      ref: {
        type: 'ref/resource',
        uri: resolvedResourceTemplate.template.uriTemplate,
      },
      argumentName: resolvedResourceTemplate.placeholder,
      value: effectiveResourceCompleteQuery,
      contextArgs: resolvedResourceTemplate.contextArgs,
      endpointUrl: MCP_PLAYGROUND_CANONICAL_URL,
    });
  }, [resolvedResourceTemplate, effectiveResourceCompleteQuery]);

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

  const parsedPromptArgsPreview = useMemo(
    () => parseMcpArgumentsInput(promptArgsText, locale),
    [promptArgsText, locale]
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

  const executablePromptArgsPreview = useMemo(
    () =>
      parsedPromptArgsPreview.ok
        ? buildExecutablePromptArgs(
            parsedPromptArgsPreview.args,
            selectedPrompt,
            locale
          )
        : {},
    [parsedPromptArgsPreview, selectedPrompt, locale]
  );

  const promptCurlSnippet = useMemo(
    () =>
      formatMcpPromptGetCurlSnippet(
        selectedPrompt?.name ?? selectedPromptName ?? 'compare-products',
        executablePromptArgsPreview,
        MCP_PLAYGROUND_CANONICAL_URL
      ),
    [selectedPrompt, selectedPromptName, executablePromptArgsPreview]
  );

  const validatedResourceUri = useMemo(
    () => validateMcpResourceUriInput(resourceUri, locale),
    [resourceUri, locale]
  );

  const resourceCurlSnippet = useMemo(
    () =>
      validatedResourceUri.ok
        ? formatMcpResourceReadCurlSnippet(
            validatedResourceUri.uri,
            MCP_PLAYGROUND_CANONICAL_URL
          )
        : '',
    [validatedResourceUri]
  );

  const digestCurlSnippet = useMemo(
    () =>
      formatAiDigestCurlSnippet({
        format: digestFormat,
        locale: digestLocale,
        category: digestCategory || undefined,
        limit: digestLimit,
      }),
    [digestFormat, digestLocale, digestCategory, digestLimit]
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

  const handleLoadPromptsList = async () => {
    promptsListAbortRef.current?.abort();
    const controller = new AbortController();
    promptsListAbortRef.current = controller;
    const seq = ++promptsListSeqRef.current;
    setPromptsListLoading(true);
    setPromptsListError(null);

    try {
      const outcome = await executeMcpPromptsListCall({
        locale,
        requestId: seq,
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        promptsListSeqRef.current !== seq ||
        outcome.response.errorKind === 'aborted'
      ) {
        return;
      }
      if (!outcome.response.ok) {
        setPromptsListError(
          outcome.response.errorMessage ?? copy.promptsListError
        );
        return;
      }
      setPromptsList(outcome.prompts);
      setPromptsListLoaded(true);
      if (outcome.prompts.length > 0) {
        const liveSelected = selectedPromptNameRef.current;
        const stillExists =
          liveSelected.length > 0 &&
          outcome.prompts.some((p) => p.name === liveSelected);
        if (!stillExists) {
          const fallback = outcome.prompts[0]!;
          selectedPromptNameRef.current = fallback.name;
          setSelectedPromptName(fallback.name);
          setPromptArgsText(
            JSON.stringify(buildDefaultPromptArgs(fallback, locale), null, 2)
          );
          setPromptArgsError(null);
          setPromptCompleteArgName(
            fallback.arguments.find((a) => a.name !== 'locale')?.name ??
              fallback.arguments[0]?.name ??
              ''
          );
          setPromptCompleteQuery('');
          setPromptCompleteResult(null);
        }
      }
      announce(`${copy.promptsLoadedAnnouncement} (${outcome.prompts.length})`);
    } finally {
      if (promptsListAbortRef.current === controller) {
        promptsListAbortRef.current = null;
      }
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        promptsListSeqRef.current === seq
      ) {
        setPromptsListLoading(false);
      }
    }
  };

  const handleSelectPrompt = (prompt: McpListedPrompt) => {
    promptRunAbortRef.current?.abort();
    promptRunAbortRef.current = null;
    promptRunSeqRef.current += 1;
    promptCompleteAbortRef.current?.abort();
    promptCompleteAbortRef.current = null;
    promptCompleteSeqRef.current += 1;
    setPromptRunning(false);
    setPromptCompleteLoading(false);
    setPromptCompleteResult(null);
    setPromptCompleteQuery('');
    setPromptCompleteArgName(
      prompt.arguments.find((a) => a.name !== 'locale')?.name ??
        prompt.arguments[0]?.name ??
        ''
    );
    selectedPromptNameRef.current = prompt.name;
    setSelectedPromptName(prompt.name);
    setPromptArgsText(
      JSON.stringify(buildDefaultPromptArgs(prompt, locale), null, 2)
    );
    setPromptArgsError(null);
    setPromptResponse(null);
  };

  const handleCancelPromptCompletion = () => {
    promptCompleteAbortRef.current?.abort();
    promptCompleteAbortRef.current = null;
    promptCompleteSeqRef.current += 1;
    setPromptCompleteLoading(false);
  };

  const handleRequestPromptCompletion = async () => {
    if (!selectedPrompt || !activePromptCompleteArgName) return;
    promptCompleteAbortRef.current?.abort();
    const controller = new AbortController();
    promptCompleteAbortRef.current = controller;
    const seq = ++promptCompleteSeqRef.current;
    setPromptCompleteLoading(true);

    try {
      const outcome = await executeMcpCompleteCall({
        ref: { type: 'ref/prompt', name: selectedPrompt.name },
        argumentName: activePromptCompleteArgName,
        value: promptCompleteQuery,
        contextArgs: promptCompletionContextArgs,
        locale,
        requestId: seq,
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        promptCompleteSeqRef.current !== seq ||
        outcome.errorKind === 'aborted'
      ) {
        return;
      }
      setPromptCompleteResult(outcome);
      if (outcome.ok) {
        announce(
          `${copy.completionLoadedAnnouncement} (${outcome.values.length})`
        );
      } else if (outcome.errorMessage) {
        announce(outcome.errorMessage);
      }
    } finally {
      if (promptCompleteAbortRef.current === controller) {
        promptCompleteAbortRef.current = null;
      }
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        promptCompleteSeqRef.current === seq
      ) {
        setPromptCompleteLoading(false);
      }
    }
  };

  const handleApplyPromptSuggestion = (value: string) => {
    if (!activePromptCompleteArgName) return;
    const updated = applyPromptArgCompletion(
      promptArgsText,
      activePromptCompleteArgName,
      value,
      locale
    );
    if (!updated.ok) {
      setPromptArgsError(updated.message);
      announce(updated.message);
      return;
    }
    setPromptArgsText(updated.text);
    setPromptArgsError(null);
    announce(
      `${copy.completionAppliedAnnouncement}: ${activePromptCompleteArgName}=${value}`
    );
  };

  const handleCancelPromptRun = () => {
    promptRunAbortRef.current?.abort();
    promptRunAbortRef.current = null;
    promptRunSeqRef.current += 1;
    setPromptRunning(false);
  };

  const executeRunPrompt = async (argsTextOverride?: string) => {
    const targetName = selectedPrompt?.name ?? selectedPromptName;
    if (!targetName) return;
    const rawArgs = argsTextOverride ?? promptArgsText;
    const parsed = parseMcpArgumentsInput(rawArgs, locale);
    if (!parsed.ok) {
      setPromptArgsError(parsed.message);
      announce(parsed.message);
      return;
    }

    const executableArgs = buildExecutablePromptArgs(
      parsed.args,
      selectedPrompt,
      locale
    );

    setPromptArgsError(null);
    promptRunAbortRef.current?.abort();
    const controller = new AbortController();
    promptRunAbortRef.current = controller;
    const seq = ++promptRunSeqRef.current;
    setPromptRunning(true);

    try {
      const outcome = await executeMcpPromptGetCall({
        promptName: targetName,
        args: executableArgs,
        locale,
        requestId: seq,
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        promptRunSeqRef.current !== seq ||
        outcome.errorKind === 'aborted'
      ) {
        return;
      }
      setPromptResponse(outcome);
      const statusText = outcome.ok
        ? copy.statusOk
        : (outcome.errorMessage ?? copy.statusError);
      announce(
        outcome.latencyMs !== null
          ? `${targetName}: ${statusText} (${outcome.latencyMs} ${copy.latencyUnitMs})`
          : `${targetName}: ${statusText}`
      );
    } finally {
      if (promptRunAbortRef.current === controller) {
        promptRunAbortRef.current = null;
      }
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        promptRunSeqRef.current === seq
      ) {
        setPromptRunning(false);
      }
    }
  };

  const handleRunPrompt = () => {
    void executeRunPrompt();
  };

  const handleApplyAndRunPromptSuggestion = (value: string) => {
    if (!activePromptCompleteArgName || !selectedPrompt) return;
    const updated = applyPromptArgCompletion(
      promptArgsText,
      activePromptCompleteArgName,
      value,
      locale
    );
    if (!updated.ok) {
      setPromptArgsError(updated.message);
      announce(updated.message);
      return;
    }
    setPromptArgsText(updated.text);
    setPromptArgsError(null);
    announce(
      `${copy.completionAppliedAndRunningAnnouncement}: ${activePromptCompleteArgName}=${value}`
    );
    void executeRunPrompt(updated.text);
  };

  const handleLoadResourcesList = async () => {
    resourcesListAbortRef.current?.abort();
    const controller = new AbortController();
    resourcesListAbortRef.current = controller;
    const seq = ++resourcesListSeqRef.current;
    setResourcesListLoading(true);
    setResourcesListError(null);

    try {
      const [resOutcome, tplOutcome] = await Promise.all([
        executeMcpResourcesListCall({
          locale,
          requestId: seq * 2 - 1,
          signal: controller.signal,
        }),
        executeMcpResourceTemplatesListCall({
          locale,
          requestId: seq * 2,
          signal: controller.signal,
        }),
      ]);
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        resourcesListSeqRef.current !== seq ||
        resOutcome.response.errorKind === 'aborted' ||
        tplOutcome.response.errorKind === 'aborted'
      ) {
        return;
      }
      if (resOutcome.response.ok) {
        setResourcesList(resOutcome.resources);
      }
      if (tplOutcome.response.ok) {
        setResourceTemplates(tplOutcome.templates);
      }
      const bothOk = resOutcome.response.ok && tplOutcome.response.ok;
      if (!bothOk) {
        const failedMessage = !resOutcome.response.ok
          ? resOutcome.response.errorMessage
          : tplOutcome.response.errorMessage;
        setResourcesListError(failedMessage ?? copy.resourcesListError);
      }
      setResourcesListLoaded(bothOk);
      if (bothOk) {
        announce(
          `${copy.resourcesLoadedAnnouncement} (${resOutcome.resources.length} + ${tplOutcome.templates.length})`
        );
      }
    } finally {
      if (resourcesListAbortRef.current === controller) {
        resourcesListAbortRef.current = null;
      }
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        resourcesListSeqRef.current === seq
      ) {
        setResourcesListLoading(false);
      }
    }
  };

  const handleCancelResourceRun = () => {
    resourceRunAbortRef.current?.abort();
    resourceRunAbortRef.current = null;
    resourceRunSeqRef.current += 1;
    setResourceRunning(false);
  };

  const handleResourceUriChange = (
    nextUri: string,
    options?: {
      readonly templateUri?: string | null;
      readonly preserveCompletion?: boolean;
    }
  ) => {
    resourceRunAbortRef.current?.abort();
    resourceRunAbortRef.current = null;
    resourceRunSeqRef.current += 1;
    setResourceRunning(false);
    setResourceResponse(null);
    setResourceUriError(null);
    setResourceUri(nextUri);

    const transition = computeResourceUriTransition({
      templates: resourceTemplates,
      staticResourceUris: resourcesList.map((r) => r.uri),
      prevUri: resourceUri,
      nextUri,
      prevSelectedTemplateUri: selectedResourceTemplateUri,
      prevArgName: resourceCompleteArgName,
      explicitTemplateUri: options?.templateUri,
      preserveCompletion: options?.preserveCompletion,
    });

    setSelectedResourceTemplateUri(transition.nextSelectedTemplateUri);
    if (transition.shouldResetCompletion) {
      resourceCompleteAbortRef.current?.abort();
      resourceCompleteAbortRef.current = null;
      resourceCompleteSeqRef.current += 1;
      setResourceCompleteLoading(false);
      setResourceCompleteResult(null);
      setResourceCompleteQuery(transition.nextQuery);
      setResourceCompleteArgName(transition.nextArgName);
    }
  };

  const handleCancelResourceCompletion = () => {
    resourceCompleteAbortRef.current?.abort();
    resourceCompleteAbortRef.current = null;
    resourceCompleteSeqRef.current += 1;
    setResourceCompleteLoading(false);
  };

  const handleRequestResourceCompletion = async () => {
    if (!resolvedResourceTemplate) return;
    const targetTemplateUri = resolvedResourceTemplate.template.uriTemplate;
    const targetPlaceholder = resolvedResourceTemplate.placeholder;
    const queryValue =
      resourceCompleteQuery ?? resolvedResourceTemplate.queryValue;
    setResourceCompleteArgName(targetPlaceholder);
    resourceCompleteAbortRef.current?.abort();
    const controller = new AbortController();
    resourceCompleteAbortRef.current = controller;
    const seq = ++resourceCompleteSeqRef.current;
    setResourceCompleteLoading(true);

    try {
      const outcome = await executeMcpCompleteCall({
        ref: {
          type: 'ref/resource',
          uri: targetTemplateUri,
        },
        argumentName: targetPlaceholder,
        value: queryValue,
        contextArgs: resolvedResourceTemplate.contextArgs,
        locale,
        requestId: seq,
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        resourceCompleteSeqRef.current !== seq ||
        outcome.errorKind === 'aborted'
      ) {
        return;
      }
      setResourceCompleteResult({
        templateUri: targetTemplateUri,
        placeholder: targetPlaceholder,
        result: outcome,
      });
      if (outcome.ok) {
        announce(
          `${copy.completionLoadedAnnouncement} (${outcome.values.length})`
        );
      } else if (outcome.errorMessage) {
        announce(outcome.errorMessage);
      }
    } finally {
      if (resourceCompleteAbortRef.current === controller) {
        resourceCompleteAbortRef.current = null;
      }
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        resourceCompleteSeqRef.current === seq
      ) {
        setResourceCompleteLoading(false);
      }
    }
  };

  const handleApplyResourceSuggestion = (value: string) => {
    if (!resolvedResourceTemplate || !resourceCompleteResult) return;
    const targetTemplateUri = resolvedResourceTemplate.template.uriTemplate;
    if (resourceCompleteResult.templateUri !== targetTemplateUri) return;
    const targetPlaceholder = resourceCompleteResult.placeholder;
    const filledUri = applyResourceTemplateCompletion(
      targetTemplateUri,
      targetPlaceholder,
      value,
      resourceUri
    );
    const nextMatch = resolveSelectedResourceTemplate(
      [resolvedResourceTemplate.template],
      filledUri,
      targetTemplateUri
    );
    const nextUnfilled = nextMatch?.placeholders.find(
      (name) => !nextMatch.filledValues[name]
    );
    handleResourceUriChange(filledUri, {
      templateUri: targetTemplateUri,
      preserveCompletion: !nextUnfilled,
    });
    if (nextUnfilled) {
      setResourceCompleteArgName(nextUnfilled);
      setResourceCompleteQuery(null);
      setResourceCompleteResult(null);
    } else {
      setResourceCompleteArgName(targetPlaceholder);
      setResourceCompleteQuery(value);
    }
    announce(`${copy.completionAppliedAnnouncement}: ${filledUri}`);
  };

  const handleReadResource = async () => {
    const validated = validateMcpResourceUriInput(resourceUri, locale);
    if (!validated.ok) {
      setResourceUriError(validated.message);
      announce(validated.message);
      return;
    }

    setResourceUriError(null);
    resourceRunAbortRef.current?.abort();
    const controller = new AbortController();
    resourceRunAbortRef.current = controller;
    const seq = ++resourceRunSeqRef.current;
    setResourceRunning(true);

    try {
      const outcome = await executeMcpResourceReadCall({
        uri: validated.uri,
        locale,
        requestId: seq,
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        resourceRunSeqRef.current !== seq ||
        outcome.errorKind === 'aborted'
      ) {
        return;
      }
      setResourceResponse(outcome);
      const statusText = outcome.ok
        ? copy.statusOk
        : (outcome.errorMessage ?? copy.statusError);
      announce(
        outcome.latencyMs !== null
          ? `${validated.uri}: ${statusText} (${outcome.latencyMs} ${copy.latencyUnitMs})`
          : `${validated.uri}: ${statusText}`
      );
    } finally {
      if (resourceRunAbortRef.current === controller) {
        resourceRunAbortRef.current = null;
      }
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        resourceRunSeqRef.current === seq
      ) {
        setResourceRunning(false);
      }
    }
  };

  const handleSelectMode = (nextMode: McpPlaygroundMode) => {
    setActiveMode(nextMode);
    if (nextMode === 'prompts' && !promptsListLoaded && !promptsListLoading) {
      void handleLoadPromptsList();
    } else if (
      nextMode === 'resources' &&
      !resourcesListLoaded &&
      !resourcesListLoading
    ) {
      void handleLoadResourcesList();
    }
  };

  const handleCancelDigest = () => {
    digestAbortRef.current?.abort();
    digestAbortRef.current = null;
    digestSeqRef.current += 1;
    setDigestLoading(false);
  };

  const handleDigestParamChange = (next: {
    format?: AiDigestInspectorFormat;
    locale?: McpPlaygroundLocale;
    category?: string;
    limit?: number;
  }) => {
    digestAbortRef.current?.abort();
    digestAbortRef.current = null;
    digestSeqRef.current += 1;
    setDigestLoading(false);
    setDigestResponse(null);
    if (next.format !== undefined) setDigestFormat(next.format);
    if (next.locale !== undefined) setDigestLocale(next.locale);
    if (next.category !== undefined) setDigestCategory(next.category);
    if (next.limit !== undefined) setDigestLimit(next.limit);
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
        category: digestCategory || undefined,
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

  const activePromptOutputText = useMemo(() => {
    if (!promptResponse) return '';
    return promptOutputTab === 'markdown'
      ? promptResponse.markdown
      : promptResponse.rawJson;
  }, [promptResponse, promptOutputTab]);

  const activeResourceOutputText = useMemo(() => {
    if (!resourceResponse) return '';
    return resourceOutputTab === 'markdown'
      ? resourceResponse.markdown
      : resourceResponse.rawJson;
  }, [resourceResponse, resourceOutputTab]);

  const resolveRpcBadgeMeta = (res: ParsedMcpResponse | null) => {
    const variant: 'default' | 'warning' | 'success' | 'danger' = !res
      ? 'default'
      : res.isToolNotFound
        ? 'warning'
        : res.ok
          ? 'success'
          : res.errorKind === 'timeout' || res.errorKind === 'too_large'
            ? 'warning'
            : 'danger';
    const text = !res
      ? null
      : res.isToolNotFound
        ? copy.statusToolNotFound
        : res.errorKind === 'timeout'
          ? copy.statusTimeout
          : res.errorKind === 'too_large'
            ? copy.statusTooLarge
            : res.errorKind === 'network_error'
              ? copy.statusNetworkError
              : res.errorKind === 'invalid_json'
                ? copy.statusInvalidJson
                : res.ok
                  ? `HTTP ${res.statusCode} - ${copy.statusOk}`
                  : res.statusCode > 0
                    ? `HTTP ${res.statusCode} - ${copy.statusError}`
                    : copy.statusError;
    return { variant, text };
  };

  const { variant: statusBadgeVariant, text: statusBadgeText } =
    resolveRpcBadgeMeta(response);
  const { variant: promptStatusVariant, text: promptStatusText } =
    resolveRpcBadgeMeta(promptResponse);
  const { variant: resourceStatusVariant, text: resourceStatusText } =
    resolveRpcBadgeMeta(resourceResponse);

  const activeDigestResponse = useMemo(
    () =>
      doesAiDigestResponseMatchParams(digestResponse, {
        format: digestFormat,
        locale: digestLocale,
        category: digestCategory || null,
        limit: digestLimit,
      })
        ? digestResponse
        : null,
    [digestResponse, digestFormat, digestLocale, digestCategory, digestLimit]
  );

  const digestStatusVariant = !activeDigestResponse
    ? 'default'
    : activeDigestResponse.ok
      ? 'success'
      : activeDigestResponse.errorKind === 'timeout' ||
          activeDigestResponse.errorKind === 'too_large'
        ? 'warning'
        : 'danger';

  const digestStatusText = !activeDigestResponse
    ? null
    : activeDigestResponse.errorKind === 'timeout'
      ? copy.statusTimeout
      : activeDigestResponse.errorKind === 'too_large'
        ? copy.statusTooLarge
        : activeDigestResponse.errorKind === 'network_error'
          ? copy.statusNetworkError
          : activeDigestResponse.errorKind === 'invalid_json'
            ? copy.statusInvalidJson
            : activeDigestResponse.errorKind === 'invalid_query'
              ? copy.digestInvalidQuery
              : activeDigestResponse.ok
                ? `HTTP ${activeDigestResponse.statusCode} - ${copy.statusOk}`
                : activeDigestResponse.statusCode > 0
                  ? `HTTP ${activeDigestResponse.statusCode} - ${copy.statusError}`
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

        {/* Playground Mode Switcher: Tools (21) / Prompts / Resources */}
        <div
          role="tablist"
          aria-label={copy.modeTabsAriaLabel}
          className="mb-[20px] flex flex-nowrap gap-[4px] overflow-x-auto border-b-[1px] border-solid border-border-subtle"
        >
          {MCP_PLAYGROUND_MODES.map((mode) => {
            const isActive = activeMode === mode;
            const label =
              mode === 'tools'
                ? copy.modeTabTools
                : mode === 'prompts'
                  ? copy.modeTabPrompts
                  : copy.modeTabResources;
            return (
              <button
                key={mode}
                ref={(el) => {
                  modeTabRefs.current[mode] = el;
                }}
                id={`${modeTabPrefix}-tab-${mode}`}
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                onClick={() => handleSelectMode(mode)}
                onKeyDown={(event) =>
                  handleTablistKeyDown(
                    event,
                    MCP_PLAYGROUND_MODES,
                    mode,
                    handleSelectMode,
                    modeTabRefs
                  )
                }
                className={cn(
                  'relative min-h-[44px] shrink-0 whitespace-nowrap border-0 bg-transparent px-[14px] text-[13px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ink-primary',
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

        {/* Tools Panel (All 21 Read-Only MCP Tools Grouped) */}
        <div
          role="tabpanel"
          aria-labelledby={`${modeTabPrefix}-tab-tools`}
          hidden={activeMode !== 'tools'}
        >
          {/* Preset Selector */}
          <div className="mb-[20px]">
            <div className="mb-[10px] text-[13px] font-semibold text-fg-primary">
              {copy.presetsLabel} ({MCP_TOOL_PRESETS.length})
            </div>
            <div
              role="group"
              aria-label={copy.presetsLabel}
              className="space-y-[14px]"
              data-testid="mcp-tool-preset-groups"
            >
              {groupedPresets.map(({ group, presets }) => (
                <div
                  key={group.id}
                  data-testid={`mcp-preset-group-${group.id}`}
                >
                  <div className="mb-[6px] text-[12px] font-semibold uppercase tracking-[0.04em] text-fg-secondary">
                    {group.label[locale]} ({presets.length})
                  </div>
                  <div className="grid grid-cols-1 gap-[8px] sm:grid-cols-2 lg:grid-cols-3">
                    {presets.map((preset) => {
                      const isSelected = preset.id === selectedPreset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() => handleSelectPreset(preset.id)}
                          className={cn(
                            'flex min-h-[44px] w-full min-w-0 flex-col items-start justify-start rounded-[10px] border-[1px] border-solid p-[12px] text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary',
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
                              <span className="shrink-0 rounded-[4px] border-[1px] border-solid border-status-warn-fg/30 bg-status-warn-bg px-[6px] py-[1px] text-[12px] font-semibold text-status-warn-fg">
                                {copy.previewTag}
                              </span>
                            ) : null}
                          </span>
                          <code className="mt-[2px] break-all font-mono text-[12px] text-ink-primary">
                            {preset.name}
                          </code>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
            <p className="mt-[10px] mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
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
                                  'break-all font-mono text-[12px]',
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
                  className="inline-flex min-h-[44px] items-center gap-[6px] rounded-[6px] border-0 bg-transparent px-[10px] text-[12px] font-medium text-fg-secondary hover:bg-elevated hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary sm:min-h-[32px]"
                >
                  <RouteUiIcon
                    name="arrowCounterclockwise"
                    aria-hidden="true"
                  />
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
                          'relative min-h-[44px] shrink-0 whitespace-nowrap border-0 bg-transparent px-[14px] text-[13px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ink-primary',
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
        </div>

        {/* Prompts Panel (Dynamic prompts/list + prompts/get) */}
        <div
          role="tabpanel"
          aria-labelledby={`${modeTabPrefix}-tab-prompts`}
          hidden={activeMode !== 'prompts'}
          data-testid="mcp-prompts-panel"
        >
          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[10px]">
            <div className="text-[13px] font-semibold text-fg-primary">
              {copy.promptsListLabel}
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={handleLoadPromptsList}
              disabled={promptsListLoading}
              className="min-h-[44px]"
            >
              <RouteUiIcon name="arrowClockwise" aria-hidden="true" />
              <span>
                {promptsListLoading
                  ? copy.promptsLoadingButton
                  : copy.promptsLoadButton}
              </span>
            </Button>
          </div>

          {promptsListError ? (
            <div
              role="alert"
              className="mb-[14px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg p-[12px] text-[13px] text-status-bad-fg"
            >
              {promptsListError}
            </div>
          ) : null}

          {promptsList.length > 0 ? (
            <div className="mb-[16px]">
              <div
                role="group"
                aria-label={copy.promptsListLabel}
                className="grid grid-cols-1 gap-[8px] sm:grid-cols-2 lg:grid-cols-3"
              >
                {promptsList.map((prompt) => {
                  const isSelected = selectedPrompt?.name === prompt.name;
                  return (
                    <button
                      key={prompt.name}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => handleSelectPrompt(prompt)}
                      className={cn(
                        'flex min-h-[44px] w-full min-w-0 flex-col items-start justify-start rounded-[10px] border-[1px] border-solid p-[12px] text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary',
                        isSelected
                          ? 'border-ink-primary bg-brand-bg/70 text-fg-primary'
                          : 'border-border-strong bg-elevated text-fg-primary hover:border-ink-primary/60 hover:bg-surface'
                      )}
                    >
                      <span className="text-[13px] font-semibold text-fg-primary">
                        {prompt.title}
                      </span>
                      <code className="mt-[2px] break-all font-mono text-[12px] text-ink-primary">
                        {prompt.name}
                      </code>
                    </button>
                  );
                })}
              </div>

              {selectedPrompt ? (
                <div className="mt-[10px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated/60 p-[12px]">
                  <p className="mb-[8px]! text-[13px] leading-[1.5]! text-fg-secondary!">
                    {selectedPrompt.description}
                  </p>
                  {selectedPrompt.arguments.length > 0 ? (
                    <div className="flex flex-wrap gap-[6px]">
                      {selectedPrompt.arguments.map((arg) => (
                        <Badge
                          key={arg.name}
                          variant={arg.required ? 'brand' : 'default'}
                        >
                          <code className="font-mono text-[12px]">
                            {arg.name}
                          </code>
                          <span>
                            (
                            {arg.required
                              ? copy.promptsRequiredBadge
                              : copy.promptsOptionalBadge}
                            )
                          </span>
                        </Badge>
                      ))}
                    </div>
                  ) : null}

                  {selectedPrompt.arguments.length > 0 &&
                  activePromptCompleteArgName ? (
                    <div
                      className="mt-[12px] border-t-[1px] border-solid border-border-subtle pt-[12px]"
                      data-testid="mcp-prompt-completions"
                    >
                      <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
                        <div className="text-[12px] font-semibold text-fg-primary">
                          {copy.completionSuggestionsLabel}
                        </div>
                        <div
                          className="flex flex-wrap items-center gap-[6px]"
                          data-testid="mcp-prompt-completion-context"
                        >
                          <span className="text-[12px] font-medium text-fg-secondary">
                            {copy.completionContextLabel}:
                          </span>
                          {promptCompletionContextEntries.length > 0 ? (
                            promptCompletionContextEntries.map(([key, val]) => (
                              <Badge key={key} variant="default">
                                <code className="break-all font-mono text-[12px]">
                                  {key}={val}
                                </code>
                              </Badge>
                            ))
                          ) : (
                            <span className="text-[12px] text-fg-secondary">
                              {copy.completionContextEmpty}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="grid grid-cols-1 gap-[10px] lg:grid-cols-12">
                        <div className="min-w-0 lg:col-span-7">
                          <div className="flex flex-wrap items-end gap-[8px]">
                            <div className="flex flex-col gap-[4px]">
                              <label
                                htmlFor={promptCompletionArgId}
                                className="text-[12px] font-medium text-fg-secondary"
                              >
                                {copy.completionArgLabel}
                              </label>
                              <select
                                id={promptCompletionArgId}
                                value={activePromptCompleteArgName}
                                onChange={(event) => {
                                  promptCompleteAbortRef.current?.abort();
                                  promptCompleteAbortRef.current = null;
                                  promptCompleteSeqRef.current += 1;
                                  setPromptCompleteLoading(false);
                                  setPromptCompleteResult(null);
                                  setPromptCompleteArgName(event.target.value);
                                }}
                                className="min-h-[44px] rounded-[8px] border-[1px] border-solid border-border-strong bg-surface px-[10px] font-mono text-[12px] text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                              >
                                {selectedPrompt.arguments.map((arg) => (
                                  <option key={arg.name} value={arg.name}>
                                    {arg.name}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div className="flex min-w-[160px] flex-1 flex-col gap-[4px]">
                              <label
                                htmlFor={promptCompletionQueryId}
                                className="text-[12px] font-medium text-fg-secondary"
                              >
                                {copy.completionQueryLabel}
                              </label>
                              <input
                                id={promptCompletionQueryId}
                                type="text"
                                value={promptCompleteQuery}
                                onChange={(event) => {
                                  promptCompleteAbortRef.current?.abort();
                                  promptCompleteAbortRef.current = null;
                                  promptCompleteSeqRef.current += 1;
                                  setPromptCompleteLoading(false);
                                  setPromptCompleteQuery(event.target.value);
                                }}
                                onKeyDown={(event) => {
                                  if (
                                    event.key === 'Enter' &&
                                    !event.nativeEvent.isComposing &&
                                    event.nativeEvent.keyCode !== 229 &&
                                    !event.shiftKey
                                  ) {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    if (!promptCompleteLoading) {
                                      void handleRequestPromptCompletion();
                                    }
                                  }
                                }}
                                placeholder={copy.completionQueryPlaceholder}
                                maxLength={MCP_COMPLETION_MAX_QUERY_LENGTH}
                                spellCheck={false}
                                className="min-h-[44px] w-full rounded-[8px] border-[1px] border-solid border-border-strong bg-surface px-[10px] font-mono text-[12px] text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                              />
                            </div>
                            <Button
                              type="button"
                              variant="outline"
                              onClick={handleRequestPromptCompletion}
                              disabled={promptCompleteLoading}
                              className="min-h-[44px]"
                            >
                              <RouteUiIcon
                                name="arrowClockwise"
                                aria-hidden="true"
                              />
                              <span>
                                {promptCompleteLoading
                                  ? copy.completionLoadingButton
                                  : copy.completionButton}
                              </span>
                            </Button>
                            {promptCompleteLoading ? (
                              <Button
                                type="button"
                                variant="outline"
                                onClick={handleCancelPromptCompletion}
                                className="min-h-[44px]"
                              >
                                <RouteUiIcon
                                  name="xCircle"
                                  aria-hidden="true"
                                />
                                <span>{copy.cancelButton}</span>
                              </Button>
                            ) : null}
                            <Button
                              type="button"
                              variant="outline"
                              onClick={() =>
                                handleCopy(
                                  'prompt-completion-curl',
                                  promptCompleteCurlSnippet,
                                  copy.copiedCurlAnnouncement
                                )
                              }
                              className="min-h-[44px]"
                            >
                              {copyState?.target === 'prompt-completion-curl' &&
                              copyState.ok ? (
                                <RouteUiIcon name="check2" aria-hidden="true" />
                              ) : (
                                <RouteUiIcon
                                  name="clipboard"
                                  aria-hidden="true"
                                />
                              )}
                              <span>
                                {copyState?.target === 'prompt-completion-curl'
                                  ? copyState.ok
                                    ? copy.copiedLabel
                                    : copy.copyFailedLabel
                                  : copy.copyCurlButton}
                              </span>
                            </Button>
                          </div>

                          {promptCompleteResult ? (
                            <div className="mt-[10px]">
                              {promptCompleteResult.methodNotFound ? (
                                <div
                                  role="note"
                                  className="rounded-[8px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg p-[10px] text-[12px] text-status-warn-fg"
                                >
                                  {copy.completionNotSupported}
                                </div>
                              ) : !promptCompleteResult.ok ? (
                                <div
                                  role="alert"
                                  className="rounded-[8px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg p-[10px] text-[12px] text-status-bad-fg"
                                >
                                  {promptCompleteResult.errorMessage ??
                                    copy.completionError}
                                </div>
                              ) : promptCompleteResult.values.length === 0 ? (
                                <p className="mb-[0px]! text-[12px] text-fg-secondary">
                                  {copy.completionEmpty}
                                </p>
                              ) : (
                                <>
                                  <div
                                    role="group"
                                    aria-label={copy.completionSuggestionsLabel}
                                    className="flex flex-wrap gap-[6px]"
                                  >
                                    {promptCompleteResult.values.map((val) => (
                                      <div
                                        key={val}
                                        className="inline-flex max-w-full flex-wrap items-center gap-[4px] rounded-[10px] border-[1px] border-solid border-border-strong bg-surface p-[2px]"
                                      >
                                        <button
                                          type="button"
                                          onClick={() =>
                                            handleApplyPromptSuggestion(val)
                                          }
                                          className="inline-flex min-h-[44px] min-w-0 items-center break-all rounded-[8px] border-0 bg-transparent px-[10px] py-[6px] font-mono text-[12px] text-fg-primary transition-colors hover:bg-brand-bg/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                                        >
                                          {val}
                                        </button>
                                        <button
                                          type="button"
                                          disabled={promptRunning}
                                          onClick={() =>
                                            handleApplyAndRunPromptSuggestion(
                                              val
                                            )
                                          }
                                          aria-label={`${copy.completionApplyAndRunAriaPrefix}: ${activePromptCompleteArgName}=${val}`}
                                          className="inline-flex min-h-[44px] shrink-0 items-center gap-[4px] rounded-[8px] border-[1px] border-solid border-ink-primary/40 bg-brand-bg/40 px-[10px] py-[6px] text-[12px] font-semibold text-ink-primary transition-colors hover:bg-ink-primary hover:text-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary disabled:opacity-50"
                                        >
                                          <RouteUiIcon
                                            name="playFill"
                                            aria-hidden="true"
                                          />
                                          <span>
                                            {copy.completionApplyAndRunButton}
                                          </span>
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                  {promptCompleteResult.hasMore ? (
                                    <p className="mt-[6px] mb-[0px]! text-[13px] text-fg-secondary">
                                      {copy.completionHasMoreHint}
                                    </p>
                                  ) : null}
                                </>
                              )}
                            </div>
                          ) : null}
                        </div>

                        <div className="min-w-0 lg:col-span-5">
                          <div className="mb-[4px] text-[12px] font-medium text-fg-secondary">
                            {copy.completionCurlHeading}
                          </div>
                          <pre
                            role="region"
                            aria-label={copy.completionCopyCurlAriaLabel}
                            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable code region requires keyboard focusability
                            tabIndex={0}
                            className="m-0 max-h-[120px] w-full overflow-auto rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[10px] font-mono text-[12px] leading-[1.45] whitespace-pre-wrap break-all text-ink-warning focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                          >
                            <code>{promptCompleteCurlSnippet}</code>
                          </pre>
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="mb-[16px] rounded-[10px] border-[1px] border-dashed border-border-strong bg-elevated p-[20px] text-center">
              <div className="text-[14px] font-semibold text-fg-primary">
                {copy.promptsEmptyTitle}
              </div>
              <p className="mx-auto mt-[6px] mb-[0px]! max-w-[540px] text-[13px] leading-[1.5]! text-fg-secondary!">
                {copy.promptsEmptyBody}
              </p>
            </div>
          )}

          <div className="mb-[20px] grid grid-cols-1 gap-[16px] lg:grid-cols-12">
            <div className="min-w-0 lg:col-span-7">
              <div className="mb-[6px] flex flex-wrap items-center justify-between gap-[8px]">
                <label
                  htmlFor={promptArgsInputId}
                  className="text-[13px] font-semibold text-fg-primary"
                >
                  {copy.promptsArgsLabel}
                </label>
                {selectedPrompt ? (
                  <button
                    type="button"
                    onClick={() => {
                      setPromptArgsText(
                        JSON.stringify(
                          buildDefaultPromptArgs(selectedPrompt, locale),
                          null,
                          2
                        )
                      );
                      setPromptArgsError(null);
                    }}
                    className="inline-flex min-h-[44px] items-center gap-[6px] rounded-[6px] border-0 bg-transparent px-[10px] text-[12px] font-medium text-fg-secondary hover:bg-elevated hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary sm:min-h-[32px]"
                  >
                    <RouteUiIcon
                      name="arrowCounterclockwise"
                      aria-hidden="true"
                    />
                    <span>{copy.resetArgsButton}</span>
                  </button>
                ) : null}
              </div>
              <textarea
                id={promptArgsInputId}
                value={promptArgsText}
                onChange={(event) => {
                  setPromptArgsText(event.target.value);
                  if (promptArgsError) setPromptArgsError(null);
                }}
                maxLength={MCP_PLAYGROUND_MAX_ARGS_CHARS}
                spellCheck={false}
                rows={5}
                aria-invalid={promptArgsError ? true : undefined}
                aria-describedby={
                  promptArgsError ? promptArgsErrorId : undefined
                }
                className={cn(
                  'w-full resize-y rounded-[10px] border-[1px] border-solid bg-elevated p-[12px] font-mono text-[13px] leading-[1.5] text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary',
                  promptArgsError
                    ? 'border-status-bad-fg'
                    : 'border-border-strong'
                )}
              />
              {promptArgsError ? (
                <p
                  id={promptArgsErrorId}
                  role="alert"
                  className="mt-[6px] mb-[0px]! text-[13px] font-medium text-status-bad-fg"
                >
                  {promptArgsError}
                </p>
              ) : (
                <p className="mt-[6px] mb-[0px]! text-[12px] text-fg-secondary">
                  {copy.promptsArgsHint}
                </p>
              )}

              <div className="mt-[12px] flex flex-wrap items-center gap-[8px]">
                <Button
                  type="button"
                  variant="primary"
                  onClick={handleRunPrompt}
                  disabled={promptRunning || !selectedPrompt}
                  className="min-h-[44px] min-w-[140px]"
                >
                  <RouteUiIcon name="playFill" aria-hidden="true" />
                  <span>
                    {promptRunning
                      ? copy.promptsRunningButton
                      : copy.promptsRunButton}
                  </span>
                </Button>
                {promptRunning ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleCancelPromptRun}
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
                    handleCopy(
                      'prompt-curl',
                      promptCurlSnippet,
                      copy.copiedCurlAnnouncement
                    )
                  }
                  className="min-h-[44px]"
                >
                  {copyState?.target === 'prompt-curl' && copyState.ok ? (
                    <RouteUiIcon name="check2" aria-hidden="true" />
                  ) : (
                    <RouteUiIcon name="clipboard" aria-hidden="true" />
                  )}
                  <span>
                    {copyState?.target === 'prompt-curl'
                      ? copyState.ok
                        ? copy.copiedLabel
                        : copy.copyFailedLabel
                      : copy.copyCurlButton}
                  </span>
                </Button>
              </div>
            </div>

            <div className="min-w-0 lg:col-span-5">
              <div className="mb-[6px] flex min-h-[44px] items-center text-[13px] font-semibold text-fg-primary sm:min-h-[32px]">
                <span>cURL (prompts/get)</span>
              </div>
              <pre
                role="region"
                aria-label={copy.promptsCopyCurlAriaLabel}
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable code region requires keyboard focusability
                tabIndex={0}
                className="m-0 max-h-[220px] w-full overflow-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[12px] font-mono text-[12px] leading-[1.5] whitespace-pre-wrap break-all text-ink-warning focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
              >
                <code>{promptCurlSnippet}</code>
              </pre>
            </div>
          </div>

          <div className="border-t-[1px] border-solid border-border-subtle pt-[16px]">
            <div className="mb-[12px] flex flex-wrap items-center justify-between gap-[10px]">
              <div className="flex flex-wrap items-center gap-[8px]">
                <h3 className="m-0 text-[15px]! font-bold! text-fg-primary!">
                  {copy.responseHeading}
                </h3>
                {promptStatusText ? (
                  <Badge variant={promptStatusVariant}>
                    {promptStatusText}
                  </Badge>
                ) : null}
                {promptResponse?.latencyMs !== null &&
                promptResponse?.latencyMs !== undefined ? (
                  <Badge variant="default">
                    {promptResponse.latencyMs} {copy.latencyUnitMs}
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
                    const isActive = promptOutputTab === tabId;
                    const label =
                      tabId === 'json' ? copy.tabJson : copy.tabMarkdown;
                    return (
                      <button
                        key={tabId}
                        ref={(el) => {
                          promptOutputTabRefs.current[tabId] = el;
                        }}
                        id={`${promptOutputTabPrefix}-tab-${tabId}`}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        tabIndex={isActive ? 0 : -1}
                        onClick={() => setPromptOutputTab(tabId)}
                        onKeyDown={(event) =>
                          handleTablistKeyDown(
                            event,
                            outputTabIds,
                            tabId,
                            setPromptOutputTab,
                            promptOutputTabRefs
                          )
                        }
                        className={cn(
                          'relative min-h-[44px] shrink-0 whitespace-nowrap border-0 bg-transparent px-[14px] text-[13px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ink-primary',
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

                {promptResponse && activePromptOutputText ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() =>
                      handleCopy(
                        'prompt-output',
                        activePromptOutputText,
                        copy.copiedOutputAnnouncement
                      )
                    }
                    className="min-h-[44px]"
                  >
                    {copyState?.target === 'prompt-output' && copyState.ok ? (
                      <RouteUiIcon name="check2" aria-hidden="true" />
                    ) : (
                      <RouteUiIcon name="clipboard" aria-hidden="true" />
                    )}
                    <span>
                      {copyState?.target === 'prompt-output'
                        ? copyState.ok
                          ? copy.copiedLabel
                          : copy.copyFailedLabel
                        : copy.copyOutputButton}
                    </span>
                  </Button>
                ) : null}
              </div>
            </div>

            {promptResponse?.truncated ? (
              <div
                role="note"
                className="mb-[12px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg p-[12px] text-[13px] font-medium text-status-warn-fg"
              >
                {copy.truncatedNotice}
              </div>
            ) : null}

            <div
              role="tabpanel"
              aria-labelledby={`${promptOutputTabPrefix}-tab-${promptOutputTab}`}
              tabIndex={promptResponse ? -1 : 0}
            >
              {promptResponse ? (
                <pre
                  role="region"
                  aria-label={copy.responseHeading}
                  // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable code region requires keyboard focusability
                  tabIndex={0}
                  className={cn(
                    'm-0 max-h-[460px] w-full overflow-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] font-mono text-[12px] leading-[1.55] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary sm:text-[13px]',
                    promptOutputTab === 'markdown'
                      ? 'whitespace-pre-wrap break-words text-fg-primary'
                      : 'whitespace-pre text-ink-info'
                  )}
                >
                  <code>{activePromptOutputText}</code>
                </pre>
              ) : (
                <div className="rounded-[10px] border-[1px] border-dashed border-border-strong bg-elevated p-[24px] text-center">
                  <div className="text-[14px] font-semibold text-fg-primary">
                    {copy.emptyStateTitle}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Resources Panel (Dynamic resources/list + templates + resources/read) */}
        <div
          role="tabpanel"
          aria-labelledby={`${modeTabPrefix}-tab-resources`}
          hidden={activeMode !== 'resources'}
          data-testid="mcp-resources-panel"
        >
          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[10px]">
            <div className="text-[13px] font-semibold text-fg-primary">
              {copy.resourcesListLabel}
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={handleLoadResourcesList}
              disabled={resourcesListLoading}
              className="min-h-[44px]"
            >
              <RouteUiIcon name="arrowClockwise" aria-hidden="true" />
              <span>
                {resourcesListLoading
                  ? copy.resourcesLoadingButton
                  : copy.resourcesLoadButton}
              </span>
            </Button>
          </div>

          {resourcesListError ? (
            <div
              role="alert"
              className="mb-[14px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg p-[12px] text-[13px] text-status-bad-fg"
            >
              {resourcesListError}
            </div>
          ) : null}

          {resourcesList.length > 0 ? (
            <div
              role="group"
              aria-label={copy.resourcesListLabel}
              className="mb-[16px] grid grid-cols-1 gap-[8px] sm:grid-cols-2 lg:grid-cols-3"
            >
              {resourcesList.map((resource) => {
                const isSelected = resourceUri.trim() === resource.uri;
                return (
                  <button
                    key={resource.uri}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => handleResourceUriChange(resource.uri)}
                    className={cn(
                      'flex min-h-[44px] w-full min-w-0 flex-col items-start justify-start rounded-[10px] border-[1px] border-solid p-[12px] text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary',
                      isSelected
                        ? 'border-ink-primary bg-brand-bg/70 text-fg-primary'
                        : 'border-border-strong bg-elevated text-fg-primary hover:border-ink-primary/60 hover:bg-surface'
                    )}
                  >
                    <span className="flex w-full items-center justify-between gap-[6px]">
                      <span className="text-[13px] font-semibold text-fg-primary">
                        {resource.title}
                      </span>
                      <Badge variant="default">{resource.mimeType}</Badge>
                    </span>
                    <code className="mt-[2px] break-all font-mono text-[12px] text-ink-primary">
                      {resource.uri}
                    </code>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="mb-[16px] rounded-[10px] border-[1px] border-dashed border-border-strong bg-elevated p-[20px] text-center">
              <div className="text-[14px] font-semibold text-fg-primary">
                {copy.resourcesEmptyTitle}
              </div>
              <p className="mx-auto mt-[6px] mb-[0px]! max-w-[540px] text-[13px] leading-[1.5]! text-fg-secondary!">
                {copy.resourcesEmptyBody}
              </p>
            </div>
          )}

          {resourceTemplates.length > 0 ? (
            <div className="mb-[16px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-elevated/60 p-[12px]">
              <div className="mb-[4px] text-[13px] font-semibold text-fg-primary">
                {copy.resourcesTemplatesLabel}
              </div>
              <p className="mb-[10px]! text-[12px] leading-[1.5]! text-fg-secondary!">
                {copy.resourcesTemplatesHint}
              </p>
              <div className="flex flex-wrap gap-[8px]">
                {resourceTemplates.map((tpl) => {
                  const isTplSelected =
                    resolvedResourceTemplate?.template.uriTemplate ===
                    tpl.uriTemplate;
                  return (
                    <button
                      key={tpl.uriTemplate}
                      type="button"
                      aria-pressed={isTplSelected}
                      onClick={() => handleResourceUriChange(tpl.uriTemplate)}
                      className={cn(
                        'inline-flex min-h-[44px] max-w-full flex-col items-start justify-center rounded-[8px] border-[1px] border-solid px-[10px] py-[6px] text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary',
                        isTplSelected
                          ? 'border-ink-primary bg-brand-bg/70'
                          : 'border-border-strong bg-surface hover:border-ink-primary/60'
                      )}
                    >
                      <span className="text-[12px] font-semibold text-fg-primary">
                        {tpl.title}
                      </span>
                      <code className="break-all font-mono text-[12px] text-ink-primary">
                        {tpl.uriTemplate}
                      </code>
                    </button>
                  );
                })}
              </div>

              {resolvedResourceTemplate ? (
                <div
                  className="mt-[12px] border-t-[1px] border-solid border-border-subtle pt-[12px]"
                  data-testid="mcp-resource-completions"
                >
                  <div className="mb-[8px] text-[12px] font-semibold text-fg-primary">
                    {copy.completionSuggestionsLabel}{' '}
                    <code className="font-mono text-ink-primary">
                      {`{${resolvedResourceTemplate.placeholder}}`}
                    </code>
                  </div>
                  <div className="grid grid-cols-1 gap-[10px] lg:grid-cols-12">
                    <div className="min-w-0 lg:col-span-7">
                      <div className="flex flex-wrap items-end gap-[8px]">
                        {resolvedResourceTemplate.placeholders.length > 1 ? (
                          <div className="flex flex-col gap-[4px]">
                            <label
                              htmlFor={resourceCompletionArgId}
                              className="text-[12px] font-medium text-fg-secondary"
                            >
                              {copy.completionArgLabel}
                            </label>
                            <select
                              id={resourceCompletionArgId}
                              value={resolvedResourceTemplate.placeholder}
                              onChange={(event) => {
                                resourceCompleteAbortRef.current?.abort();
                                resourceCompleteAbortRef.current = null;
                                resourceCompleteSeqRef.current += 1;
                                setResourceCompleteLoading(false);
                                setResourceCompleteResult(null);
                                setResourceCompleteQuery(null);
                                setResourceCompleteArgName(event.target.value);
                              }}
                              className="min-h-[44px] rounded-[8px] border-[1px] border-solid border-border-strong bg-surface px-[10px] font-mono text-[12px] text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                            >
                              {resolvedResourceTemplate.placeholders.map(
                                (name) => (
                                  <option key={name} value={name}>
                                    {name}
                                  </option>
                                )
                              )}
                            </select>
                          </div>
                        ) : null}
                        <div className="flex min-w-[160px] flex-1 flex-col gap-[4px]">
                          <label
                            htmlFor={resourceCompletionQueryId}
                            className="text-[12px] font-medium text-fg-secondary"
                          >
                            {copy.completionQueryLabel}
                          </label>
                          <input
                            id={resourceCompletionQueryId}
                            type="text"
                            value={effectiveResourceCompleteQuery}
                            onChange={(event) => {
                              resourceCompleteAbortRef.current?.abort();
                              resourceCompleteAbortRef.current = null;
                              resourceCompleteSeqRef.current += 1;
                              setResourceCompleteLoading(false);
                              setResourceCompleteQuery(event.target.value);
                            }}
                            onKeyDown={(event) => {
                              if (
                                event.nativeEvent.isComposing ||
                                event.keyCode === 229
                              ) {
                                return;
                              }
                              if (event.key === 'Enter') {
                                event.preventDefault();
                                void handleRequestResourceCompletion();
                              }
                            }}
                            placeholder={copy.completionQueryPlaceholder}
                            maxLength={MCP_COMPLETION_MAX_QUERY_LENGTH}
                            spellCheck={false}
                            className="min-h-[44px] w-full rounded-[8px] border-[1px] border-solid border-border-strong bg-surface px-[10px] font-mono text-[12px] text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                          />
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={handleRequestResourceCompletion}
                          disabled={resourceCompleteLoading}
                          className="min-h-[44px]"
                        >
                          <RouteUiIcon
                            name="arrowClockwise"
                            aria-hidden="true"
                          />
                          <span>
                            {resourceCompleteLoading
                              ? copy.completionLoadingButton
                              : copy.completionButton}
                          </span>
                        </Button>
                        {resourceCompleteLoading ? (
                          <Button
                            type="button"
                            variant="outline"
                            onClick={handleCancelResourceCompletion}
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
                            handleCopy(
                              'resource-completion-curl',
                              resourceCompleteCurlSnippet,
                              copy.copiedCurlAnnouncement
                            )
                          }
                          className="min-h-[44px]"
                        >
                          {copyState?.target === 'resource-completion-curl' &&
                          copyState.ok ? (
                            <RouteUiIcon name="check2" aria-hidden="true" />
                          ) : (
                            <RouteUiIcon name="clipboard" aria-hidden="true" />
                          )}
                          <span>
                            {copyState?.target === 'resource-completion-curl'
                              ? copyState.ok
                                ? copy.copiedLabel
                                : copy.copyFailedLabel
                              : copy.copyCurlButton}
                          </span>
                        </Button>
                      </div>

                      {activeResourceCompleteResult ? (
                        <div className="mt-[10px]">
                          {activeResourceCompleteResult.methodNotFound ? (
                            <div
                              role="note"
                              className="rounded-[8px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg p-[10px] text-[12px] text-status-warn-fg"
                            >
                              {copy.completionNotSupported}
                            </div>
                          ) : !activeResourceCompleteResult.ok ? (
                            <div
                              role="alert"
                              className="rounded-[8px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg p-[10px] text-[12px] text-status-bad-fg"
                            >
                              {activeResourceCompleteResult.errorMessage ??
                                copy.completionError}
                            </div>
                          ) : activeResourceCompleteResult.values.length ===
                            0 ? (
                            <p className="mb-[0px]! text-[12px] text-fg-secondary">
                              {copy.completionEmpty}
                            </p>
                          ) : (
                            <>
                              <div
                                role="group"
                                aria-label={copy.completionSuggestionsLabel}
                                className="flex flex-wrap gap-[6px]"
                              >
                                {activeResourceCompleteResult.values.map(
                                  (val) => (
                                    <button
                                      key={val}
                                      type="button"
                                      onClick={() =>
                                        handleApplyResourceSuggestion(val)
                                      }
                                      className="inline-flex min-h-[44px] items-center rounded-[8px] border-[1px] border-solid border-border-strong bg-surface px-[12px] py-[6px] font-mono text-[12px] text-fg-primary transition-colors hover:border-ink-primary/60 hover:bg-brand-bg/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                                    >
                                      {val}
                                    </button>
                                  )
                                )}
                              </div>
                              {activeResourceCompleteResult.hasMore ? (
                                <p className="mt-[6px] mb-[0px]! text-[13px] text-fg-secondary">
                                  {copy.completionHasMoreHint}
                                </p>
                              ) : null}
                            </>
                          )}
                        </div>
                      ) : null}
                    </div>

                    <div className="min-w-0 lg:col-span-5">
                      <div className="mb-[4px] text-[12px] font-medium text-fg-secondary">
                        {copy.completionCurlHeading}
                      </div>
                      <pre
                        role="region"
                        aria-label={copy.completionCopyCurlAriaLabel}
                        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable code region requires keyboard focusability
                        tabIndex={0}
                        className="m-0 max-h-[120px] w-full overflow-auto rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[10px] font-mono text-[12px] leading-[1.45] whitespace-pre-wrap break-all text-ink-warning focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                      >
                        <code>{resourceCompleteCurlSnippet}</code>
                      </pre>
                    </div>
                  </div>
                </div>
              ) : (
                <p className="mt-[10px] mb-[0px]! text-[12px] text-fg-secondary">
                  {copy.completionPlaceholderHint}
                </p>
              )}
            </div>
          ) : null}

          <div className="mb-[20px] grid grid-cols-1 gap-[16px] lg:grid-cols-12">
            <div className="min-w-0 lg:col-span-7">
              <label
                htmlFor={resourceUriInputId}
                className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
              >
                {copy.resourcesUriLabel}
              </label>
              <input
                id={resourceUriInputId}
                type="text"
                value={resourceUri}
                onChange={(event) =>
                  handleResourceUriChange(event.target.value)
                }
                placeholder={copy.resourcesUriPlaceholder}
                maxLength={MCP_RESOURCE_URI_MAX_LENGTH}
                spellCheck={false}
                aria-invalid={resourceUriError ? true : undefined}
                aria-describedby={
                  resourceUriError ? resourceUriErrorId : undefined
                }
                className={cn(
                  'min-h-[44px] w-full rounded-[10px] border-[1px] border-solid bg-elevated px-[12px] font-mono text-[13px] text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary',
                  resourceUriError
                    ? 'border-status-bad-fg'
                    : 'border-border-strong'
                )}
              />
              {resourceUriError ? (
                <p
                  id={resourceUriErrorId}
                  role="alert"
                  className="mt-[6px] mb-[0px]! text-[13px] font-medium text-status-bad-fg"
                >
                  {resourceUriError}
                </p>
              ) : (
                <p className="mt-[6px] mb-[0px]! text-[12px] text-fg-secondary">
                  {copy.resourcesUriHint}
                </p>
              )}

              <div className="mt-[12px] flex flex-wrap items-center gap-[8px]">
                <Button
                  type="button"
                  variant="primary"
                  onClick={handleReadResource}
                  disabled={resourceRunning}
                  className="min-h-[44px] min-w-[140px]"
                >
                  <RouteUiIcon name="playFill" aria-hidden="true" />
                  <span>
                    {resourceRunning
                      ? copy.resourcesRunningButton
                      : copy.resourcesRunButton}
                  </span>
                </Button>
                {resourceRunning ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleCancelResourceRun}
                    className="min-h-[44px]"
                  >
                    <RouteUiIcon name="xCircle" aria-hidden="true" />
                    <span>{copy.cancelButton}</span>
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  disabled={!validatedResourceUri.ok}
                  onClick={() => {
                    if (!validatedResourceUri.ok) return;
                    handleCopy(
                      'resource-curl',
                      resourceCurlSnippet,
                      copy.copiedCurlAnnouncement
                    );
                  }}
                  className="min-h-[44px]"
                >
                  {copyState?.target === 'resource-curl' && copyState.ok ? (
                    <RouteUiIcon name="check2" aria-hidden="true" />
                  ) : (
                    <RouteUiIcon name="clipboard" aria-hidden="true" />
                  )}
                  <span>
                    {copyState?.target === 'resource-curl'
                      ? copyState.ok
                        ? copy.copiedLabel
                        : copy.copyFailedLabel
                      : copy.copyCurlButton}
                  </span>
                </Button>
              </div>
            </div>

            <div className="min-w-0 lg:col-span-5">
              <div className="mb-[6px] flex min-h-[44px] items-center text-[13px] font-semibold text-fg-primary sm:min-h-[32px]">
                <span>cURL (resources/read)</span>
              </div>
              <pre
                role="region"
                aria-label={copy.resourcesCopyCurlAriaLabel}
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable code region requires keyboard focusability
                tabIndex={0}
                className={cn(
                  'm-0 max-h-[180px] w-full overflow-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[12px] font-mono text-[12px] leading-[1.5] whitespace-pre-wrap break-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary',
                  validatedResourceUri.ok
                    ? 'text-ink-warning'
                    : 'text-status-warn-fg'
                )}
              >
                <code>
                  {validatedResourceUri.ok
                    ? resourceCurlSnippet
                    : copy.resourcesUriInvalid}
                </code>
              </pre>
            </div>
          </div>

          <div className="border-t-[1px] border-solid border-border-subtle pt-[16px]">
            <div className="mb-[12px] flex flex-wrap items-center justify-between gap-[10px]">
              <div className="flex flex-wrap items-center gap-[8px]">
                <h3 className="m-0 text-[15px]! font-bold! text-fg-primary!">
                  {copy.responseHeading}
                </h3>
                {resourceStatusText ? (
                  <Badge variant={resourceStatusVariant}>
                    {resourceStatusText}
                  </Badge>
                ) : null}
                {resourceResponse?.latencyMs !== null &&
                resourceResponse?.latencyMs !== undefined ? (
                  <Badge variant="default">
                    {resourceResponse.latencyMs} {copy.latencyUnitMs}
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
                    const isActive = resourceOutputTab === tabId;
                    const label =
                      tabId === 'json' ? copy.tabJson : copy.tabText;
                    return (
                      <button
                        key={tabId}
                        ref={(el) => {
                          resourceOutputTabRefs.current[tabId] = el;
                        }}
                        id={`${resourceOutputTabPrefix}-tab-${tabId}`}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        tabIndex={isActive ? 0 : -1}
                        onClick={() => setResourceOutputTab(tabId)}
                        onKeyDown={(event) =>
                          handleTablistKeyDown(
                            event,
                            outputTabIds,
                            tabId,
                            setResourceOutputTab,
                            resourceOutputTabRefs
                          )
                        }
                        className={cn(
                          'relative min-h-[44px] shrink-0 whitespace-nowrap border-0 bg-transparent px-[14px] text-[13px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ink-primary',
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

                {resourceResponse && activeResourceOutputText ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() =>
                      handleCopy(
                        'resource-output',
                        activeResourceOutputText,
                        copy.copiedOutputAnnouncement
                      )
                    }
                    className="min-h-[44px]"
                  >
                    {copyState?.target === 'resource-output' && copyState.ok ? (
                      <RouteUiIcon name="check2" aria-hidden="true" />
                    ) : (
                      <RouteUiIcon name="clipboard" aria-hidden="true" />
                    )}
                    <span>
                      {copyState?.target === 'resource-output'
                        ? copyState.ok
                          ? copy.copiedLabel
                          : copy.copyFailedLabel
                        : copy.copyOutputButton}
                    </span>
                  </Button>
                ) : null}
              </div>
            </div>

            {resourceResponse?.truncated ? (
              <div
                role="note"
                className="mb-[12px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg p-[12px] text-[13px] font-medium text-status-warn-fg"
              >
                {copy.truncatedNotice}
              </div>
            ) : null}

            <div
              role="tabpanel"
              aria-labelledby={`${resourceOutputTabPrefix}-tab-${resourceOutputTab}`}
              tabIndex={resourceResponse ? -1 : 0}
            >
              {resourceResponse ? (
                <pre
                  role="region"
                  aria-label={copy.responseHeading}
                  // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable code region requires keyboard focusability
                  tabIndex={0}
                  className={cn(
                    'm-0 max-h-[460px] w-full overflow-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] font-mono text-[12px] leading-[1.55] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary sm:text-[13px]',
                    resourceOutputTab === 'markdown'
                      ? 'whitespace-pre-wrap break-words text-fg-primary'
                      : 'whitespace-pre text-ink-info'
                  )}
                >
                  <code>{activeResourceOutputText}</code>
                </pre>
              ) : (
                <div className="rounded-[10px] border-[1px] border-dashed border-border-strong bg-elevated p-[24px] text-center">
                  <div className="text-[14px] font-semibold text-fg-primary">
                    {copy.emptyStateTitle}
                  </div>
                </div>
              )}
            </div>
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
                        onClick={() => handleDigestParamChange({ format: fmt })}
                        onKeyDown={(event) =>
                          handleTablistKeyDown(
                            event,
                            AI_DIGEST_INSPECTOR_FORMATS,
                            fmt,
                            (nextFmt) =>
                              handleDigestParamChange({ format: nextFmt }),
                            digestFormatTabRefs
                          )
                        }
                        className={cn(
                          'relative min-h-[44px] shrink-0 whitespace-nowrap border-0 bg-transparent px-[14px] text-[13px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ink-primary',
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
                    handleDigestParamChange({
                      locale: event.target.value === 'en' ? 'en' : 'vi',
                    })
                  }
                  className="min-h-[44px] rounded-[8px] border-[1px] border-solid border-border-strong bg-elevated px-[10px] text-[13px] font-medium text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                >
                  <option value="vi">vi</option>
                  <option value="en">en</option>
                </select>
              </div>

              <div className="flex w-full min-w-0 flex-col gap-[4px] sm:w-auto">
                <label
                  htmlFor={digestCategoryId}
                  className="text-[12px] font-semibold text-fg-secondary"
                >
                  {copy.digestCategoryLabel}
                </label>
                <select
                  id={digestCategoryId}
                  aria-label={copy.digestCategoryAriaLabel}
                  value={digestCategory}
                  onChange={(event) =>
                    handleDigestParamChange({ category: event.target.value })
                  }
                  className="min-h-[44px] w-full max-w-full rounded-[8px] border-[1px] border-solid border-border-strong bg-elevated px-[10px] text-[13px] font-medium text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary sm:w-auto"
                >
                  <option value="">{copy.digestCategoryAllLabel}</option>
                  {AI_DIGEST_INSPECTOR_CATEGORIES.map((slug) => (
                    <option key={slug} value={slug}>
                      {slug}
                    </option>
                  ))}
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
                      handleDigestParamChange({ limit: next });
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
              {activeDigestResponse?.latencyMs !== null &&
              activeDigestResponse?.latencyMs !== undefined ? (
                <Badge variant="default">
                  {activeDigestResponse.latencyMs} {copy.latencyUnitMs}
                </Badge>
              ) : null}
              {activeDigestResponse?.freshness ? (
                <Badge variant="default">
                  {copy.digestFreshnessLabel}: {activeDigestResponse.freshness}
                </Badge>
              ) : null}
            </div>

            {activeDigestResponse && activeDigestResponse.output ? (
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  handleCopy(
                    'digest-output',
                    activeDigestResponse.output,
                    copy.digestCopiedOutputAnnouncement
                  )
                }
                aria-label={
                  copyState?.target === 'digest-output'
                    ? copyState.ok
                      ? copy.copiedLabel
                      : copy.copyFailedLabel
                    : copy.digestCopyOutputAriaLabel
                }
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

          {activeDigestResponse?.truncated ? (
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
            {activeDigestResponse ? (
              <pre
                role="region"
                aria-label={copy.digestTitle}
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable code region requires keyboard focusability
                tabIndex={0}
                className={cn(
                  'm-0 max-h-[420px] w-full overflow-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] font-mono text-[12px] leading-[1.55] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary sm:text-[13px]',
                  activeDigestResponse.format === 'markdown'
                    ? 'whitespace-pre-wrap break-words text-fg-primary'
                    : 'whitespace-pre text-ink-info'
                )}
              >
                <code>{activeDigestResponse.output}</code>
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
                  'relative min-h-[44px] shrink-0 whitespace-nowrap border-0 bg-transparent px-[14px] text-[13px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ink-primary',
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
              aria-label={
                copyState?.target === 'config'
                  ? copyState.ok
                    ? copy.copiedLabel
                    : copy.copyFailedLabel
                  : `${copy.copyConfigAriaPrefix} ${selectedClient.label}`
              }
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
