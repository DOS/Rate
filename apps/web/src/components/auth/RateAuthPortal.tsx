'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  RouteUiIcon,
  type RouteUiIconName,
} from '@/components/elementary/RouteUiIcon';
import { getBrowserSupabase } from '@/lib/supabase/browser';
import { PASSWORD_MIN_LENGTH } from '@/lib/constants';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

export type RateAuthMode =
  'login' | 'register' | 'forgot-password' | 'two-factor-auth';

interface RateAuthPortalProps {
  mode: RateAuthMode;
  locale?: string;
}

const MAX_AUTH_REDIRECT_LENGTH = 512;
const MAX_AUTH_EMAIL_LENGTH = 254;
const MAX_AUTH_NAME_LENGTH = 120;
const MAX_AUTH_OTP_LENGTH = 8;
const MAX_AUTH_ERROR_LENGTH = 300;
const CANONICAL_AUTH_ORIGIN = 'https://rate.vn';

const CONTROL_CHARS_RE = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const WHITESPACE_RE = /\s/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ENCODED_BACKSLASH_RE = /%5c/i;
const ENCODED_PATH_SEPARATOR_RE = /%2f|%5c/i;
const ENCODED_LEADING_SLASH_RE = /^\/(?:%2f|%5c)/i;
const AUTH_PORTAL_ROUTE_RE =
  /^\/(?:(?:vi|en|cs)\/)?(?:login|register|forgot-password|two-factor-auth)\/?$/i;
const NON_DIGIT_GLOBAL_RE = /[^0-9]+/g;
const DANGEROUS_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function stripLoneSurrogates(value: string): string {
  let result = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      result += value.charAt(i);
    }
  }
  return result;
}

function sliceUtf16Safe(value: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (value.length <= maxLength) return value;
  const cut = value.slice(0, maxLength);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return cut.slice(0, -1);
  }
  return cut;
}

function safeReadOwnProp(obj: object, key: string): unknown {
  if (DANGEROUS_KEYS.has(key)) return undefined;
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function sanitizeAuthRedirectTarget(rawTarget: unknown): string {
  if (typeof rawTarget !== 'string') return '/';
  if (rawTarget.length > MAX_AUTH_REDIRECT_LENGTH) return '/';
  const cleaned = stripLoneSurrogates(rawTarget)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (
    !cleaned ||
    cleaned.length > MAX_AUTH_REDIRECT_LENGTH ||
    !cleaned.startsWith('/') ||
    cleaned.startsWith('//') ||
    cleaned.startsWith('/\\') ||
    cleaned.includes('\\') ||
    WHITESPACE_RE.test(cleaned) ||
    CONTROL_CHARS_RE.test(cleaned) ||
    SCHEME_PREFIX_RE.test(cleaned) ||
    ENCODED_LEADING_SLASH_RE.test(cleaned) ||
    ENCODED_BACKSLASH_RE.test(cleaned)
  ) {
    return '/';
  }
  try {
    const parsed = new URL(cleaned, CANONICAL_AUTH_ORIGIN);
    // Dot segments ("/.//x", "/%2e//x", "/a/..//x") normalize to a "//x" path,
    // which a router reads as another host: never a target. Also block encoded
    // path separators in pathname and percent-encoded / multi-slash auth loops.
    if (
      parsed.origin !== CANONICAL_AUTH_ORIGIN ||
      !parsed.pathname.startsWith('/') ||
      parsed.pathname.startsWith('//') ||
      parsed.pathname.includes('\\') ||
      ENCODED_PATH_SEPARATOR_RE.test(parsed.pathname)
    ) {
      return '/';
    }
    const decodedPathname = decodeURIComponent(parsed.pathname);
    if (
      !decodedPathname.startsWith('/') ||
      decodedPathname.startsWith('//') ||
      decodedPathname.includes('\\') ||
      ENCODED_PATH_SEPARATOR_RE.test(decodedPathname) ||
      CONTROL_CHARS_RE.test(decodedPathname) ||
      WHITESPACE_RE.test(decodedPathname)
    ) {
      return '/';
    }
    const collapsedPathname = new URL(
      decodedPathname.replace(/\/+/g, '/'),
      CANONICAL_AUTH_ORIGIN
    ).pathname;
    if (
      AUTH_PORTAL_ROUTE_RE.test(parsed.pathname) ||
      AUTH_PORTAL_ROUTE_RE.test(collapsedPathname)
    ) {
      return '/';
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/';
  }
}

export function buildAuthModeHref(
  basePath: '/login' | '/register' | '/two-factor-auth' | '/forgot-password',
  redirectTarget: unknown
): string {
  const safeTarget = sanitizeAuthRedirectTarget(redirectTarget);
  if (safeTarget === '/') return basePath;
  return `${basePath}?callbackUrl=${encodeURIComponent(safeTarget)}`;
}

export function buildAuthEmailRedirectUrl(
  rawOrigin: unknown,
  redirectTarget: unknown
): string {
  let safeOrigin = CANONICAL_AUTH_ORIGIN;
  if (typeof rawOrigin === 'string') {
    try {
      const parsed = new URL(rawOrigin.trim());
      if (
        (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
        !parsed.username &&
        !parsed.password &&
        parsed.origin !== 'null'
      ) {
        safeOrigin = parsed.origin;
      }
    } catch {
      safeOrigin = CANONICAL_AUTH_ORIGIN;
    }
  }
  const safeTarget = sanitizeAuthRedirectTarget(redirectTarget);
  return `${safeOrigin}${safeTarget}`;
}

export function sanitizeAuthEmail(rawEmail: unknown): string {
  if (typeof rawEmail !== 'string') return '';
  const cleaned = stripLoneSurrogates(rawEmail)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!cleaned) return '';
  return sliceUtf16Safe(cleaned, MAX_AUTH_EMAIL_LENGTH);
}

export function sanitizeAuthFullName(
  rawName: unknown,
  fallbackEmail?: unknown
): string {
  if (typeof rawName === 'string') {
    const cleaned = stripLoneSurrogates(rawName)
      .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) {
      return sliceUtf16Safe(cleaned, MAX_AUTH_NAME_LENGTH);
    }
  }
  const cleanEmail = sanitizeAuthEmail(fallbackEmail);
  if (!cleanEmail) return '';
  const localPart = cleanEmail.split('@')[0] ?? '';
  return sliceUtf16Safe(localPart, MAX_AUTH_NAME_LENGTH);
}

export function sanitizeAuthOtp(rawOtp: unknown): string {
  if (typeof rawOtp !== 'string') return '';
  const cleaned = stripLoneSurrogates(rawOtp)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .replace(NON_DIGIT_GLOBAL_RE, '');
  if (!cleaned) return '';
  return sliceUtf16Safe(cleaned, MAX_AUTH_OTP_LENGTH);
}

function sanitizeErrorText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripLoneSurrogates(raw)
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return sliceUtf16Safe(cleaned, MAX_AUTH_ERROR_LENGTH);
}

export function extractSafeAuthErrorMessage(
  err: unknown,
  fallback: string
): string {
  const safeFallback = sanitizeErrorText(fallback) || 'Authentication failed';
  if (typeof err === 'string') {
    return sanitizeErrorText(err) || safeFallback;
  }
  if (err === null || typeof err !== 'object') {
    return safeFallback;
  }
  let isErrInstance = false;
  try {
    isErrInstance = err instanceof Error;
  } catch {
    isErrInstance = false;
  }
  if (isErrInstance) {
    try {
      const msg = sanitizeErrorText((err as Error).message);
      if (msg) return msg;
    } catch {
      return safeFallback;
    }
  }
  const ownMessage = safeReadOwnProp(err, 'message');
  const cleanedOwn = sanitizeErrorText(ownMessage);
  return cleanedOwn || safeFallback;
}

function safeSearchParam(
  params: Readonly<Pick<URLSearchParams, 'get'>> | null | undefined,
  key: string
): string | null {
  if (!params) return null;
  try {
    const val = params.get(key);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

export function resolveAuthPortalRedirectTarget(
  params: Readonly<Pick<URLSearchParams, 'get'>> | null | undefined
): string {
  const callbackUrl = safeSearchParam(params, 'callbackUrl');
  const trimmedCallback = callbackUrl ? callbackUrl.trim() : '';
  const rawTarget =
    trimmedCallback.length > 0
      ? trimmedCallback
      : safeSearchParam(params, 'returnTo');
  return sanitizeAuthRedirectTarget(rawTarget);
}

function getSafeAuthOrigin(): string {
  try {
    if (typeof window === 'undefined' || !window.location) {
      return CANONICAL_AUTH_ORIGIN;
    }
    const rawOrigin = window.location.origin;
    if (typeof rawOrigin !== 'string') return CANONICAL_AUTH_ORIGIN;
    const parsed = new URL(rawOrigin);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.origin;
    }
  } catch {
    // Fall back to canonical origin when window.location is unavailable or opaque.
  }
  return CANONICAL_AUTH_ORIGIN;
}

export default function RateAuthPortal({ mode }: RateAuthPortalProps) {
  const t = useTranslations('authPortal');
  const copy = {
    badge: t('badge'),
    trustTitle: t('trustTitle'),
    trustSubtitle: t('trustSubtitle'),
    feature1Title: t('feature1Title'),
    feature1Desc: t('feature1Desc'),
    feature2Title: t('feature2Title'),
    feature2Desc: t('feature2Desc'),
    feature3Title: t('feature3Title'),
    feature3Desc: t('feature3Desc'),
    loginTitle: t('loginTitle'),
    loginSub: t('loginSub'),
    registerTitle: t('registerTitle'),
    registerSub: t('registerSub'),
    forgotTitle: t('forgotTitle'),
    forgotSub: t('forgotSub'),
    otpTitle: t('otpTitle'),
    otpSub: t('otpSub'),
    fullNameLabel: t('fullNameLabel'),
    fullNamePlaceholder: t('fullNamePlaceholder'),
    emailLabel: t('emailLabel'),
    emailPlaceholder: t('emailPlaceholder'),
    passwordLabel: t('passwordLabel'),
    passwordPlaceholder: t('passwordPlaceholder'),
    confirmPasswordLabel: t('confirmPasswordLabel'),
    confirmPasswordPlaceholder: t('confirmPasswordPlaceholder'),
    otpLabel: t('otpLabel'),
    otpPlaceholder: t('otpPlaceholder'),
    loginBtn: t('loginBtn'),
    registerBtn: t('registerBtn'),
    forgotBtn: t('forgotBtn'),
    otpVerifyBtn: t('otpVerifyBtn'),
    sendMagicOtpBtn: t('sendMagicOtpBtn'),
    submitting: t('submitting'),
    switchToRegister: t('switchToRegister'),
    switchToLogin: t('switchToLogin'),
    forgotLink: t('forgotLink'),
    otpLink: t('otpLink'),
    errPasswordMismatch: t('errPasswordMismatch'),
    errPasswordShort: t('errPasswordShort', { min: PASSWORD_MIN_LENGTH }),
    errInvalidCredentials: t('errInvalidCredentials'),
    errGeneric: t('errGeneric'),
    okLogin: t('okLogin'),
    okRegister: t('okRegister'),
    okResetSent: t('okResetSent'),
    okOtpSent: t('okOtpSent'),
    okOtpVerified: t('okOtpVerified'),
  };
  const router = useRouter();
  const searchParams = useSearchParams();
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState(() =>
    sanitizeAuthEmail(safeSearchParam(searchParams, 'email'))
  );
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [otpToken, setOtpToken] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(() =>
    safeSearchParam(searchParams, 'error') ? copy.errInvalidCredentials : null
  );
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const redirectTarget = resolveAuthPortalRedirectTarget(searchParams);
  const loginHref = buildAuthModeHref('/login', redirectTarget);
  const registerHref = buildAuthModeHref('/register', redirectTarget);
  const otpHref = buildAuthModeHref('/two-factor-auth', redirectTarget);
  const forgotHref = buildAuthModeHref('/forgot-password', redirectTarget);

  const navigateAfterAuth = (target: string, refreshAfter: boolean) => {
    try {
      router.push(target);
      if (refreshAfter) {
        router.refresh();
      }
    } catch {
      if (mountedRef.current) {
        setErrorMessage(copy.errGeneric);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);
    setLoading(true);

    try {
      const supabase = getBrowserSupabase();
      const trimmedEmail = sanitizeAuthEmail(email);

      if (mode === 'login') {
        if (password.length < PASSWORD_MIN_LENGTH) {
          if (mountedRef.current) {
            setErrorMessage(copy.errPasswordShort);
          }
          return;
        }

        const { data: sbData, error: sbError } =
          await supabase.auth.signInWithPassword({
            email: trimmedEmail,
            password,
          });

        if (!mountedRef.current) return;

        if (sbError || !sbData?.session) {
          setErrorMessage(
            extractSafeAuthErrorMessage(sbError, copy.errInvalidCredentials)
          );
          return;
        }

        setSuccessMessage(copy.okLogin);
        navigateAfterAuth(redirectTarget, true);
        return;
      }

      if (mode === 'register') {
        if (password.length < PASSWORD_MIN_LENGTH) {
          if (mountedRef.current) {
            setErrorMessage(copy.errPasswordShort);
          }
          return;
        }
        if (password !== confirmPassword) {
          if (mountedRef.current) {
            setErrorMessage(copy.errPasswordMismatch);
          }
          return;
        }

        const origin = getSafeAuthOrigin();
        const { data, error } = await supabase.auth.signUp({
          email: trimmedEmail,
          password,
          options: {
            emailRedirectTo: buildAuthEmailRedirectUrl(origin, redirectTarget),
            data: {
              full_name: sanitizeAuthFullName(fullName, trimmedEmail),
            },
          },
        });

        if (!mountedRef.current) return;

        if (error) {
          setErrorMessage(extractSafeAuthErrorMessage(error, copy.errGeneric));
          return;
        }

        setSuccessMessage(copy.okRegister);
        if (data?.session) {
          navigateAfterAuth(redirectTarget, true);
        }
        return;
      }

      if (mode === 'forgot-password') {
        const origin = getSafeAuthOrigin();
        const { error } = await supabase.auth.resetPasswordForEmail(
          trimmedEmail,
          {
            redirectTo: `${origin}${loginHref}`,
          }
        );

        if (!mountedRef.current) return;

        if (error) {
          setErrorMessage(extractSafeAuthErrorMessage(error, copy.errGeneric));
          return;
        }

        setSuccessMessage(copy.okResetSent);
        return;
      }

      if (mode === 'two-factor-auth') {
        const cleanOtp = sanitizeAuthOtp(otpToken);
        if (!cleanOtp) {
          const { error } = await supabase.auth.signInWithOtp({
            email: trimmedEmail,
          });
          if (!mountedRef.current) return;
          if (error) {
            setErrorMessage(
              extractSafeAuthErrorMessage(error, copy.errGeneric)
            );
          } else {
            setSuccessMessage(copy.okOtpSent);
          }
          return;
        }

        const { error } = await supabase.auth.verifyOtp({
          email: trimmedEmail,
          token: cleanOtp,
          type: 'email',
        });

        if (!mountedRef.current) return;

        if (error) {
          setErrorMessage(extractSafeAuthErrorMessage(error, copy.errGeneric));
          return;
        }

        setSuccessMessage(copy.okOtpVerified);
        navigateAfterAuth(redirectTarget, true);
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(extractSafeAuthErrorMessage(err, copy.errGeneric));
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  const handleSendOtpCode = async () => {
    const trimmedEmail = sanitizeAuthEmail(email);
    if (!trimmedEmail) return;
    setErrorMessage(null);
    setSuccessMessage(null);
    setLoading(true);
    try {
      const supabase = getBrowserSupabase();
      const { error } = await supabase.auth.signInWithOtp({
        email: trimmedEmail,
      });
      if (!mountedRef.current) return;
      if (error) {
        setErrorMessage(extractSafeAuthErrorMessage(error, copy.errGeneric));
      } else {
        setSuccessMessage(copy.okOtpSent);
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(extractSafeAuthErrorMessage(err, copy.errGeneric));
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  const headingTitle =
    mode === 'login'
      ? copy.loginTitle
      : mode === 'register'
        ? copy.registerTitle
        : mode === 'forgot-password'
          ? copy.forgotTitle
          : copy.otpTitle;

  const headingSub =
    mode === 'login'
      ? copy.loginSub
      : mode === 'register'
        ? copy.registerSub
        : mode === 'forgot-password'
          ? copy.forgotSub
          : copy.otpSub;

  const trustFeatures: ReadonlyArray<{
    readonly key: string;
    readonly icon: RouteUiIconName;
    readonly iconClass: string;
    readonly title: string;
    readonly desc: string;
  }> = [
    {
      key: 'reviews',
      icon: 'starFill',
      iconClass: 'bg-brand-bg text-ink-primary',
      title: copy.feature1Title,
      desc: copy.feature1Desc,
    },
    {
      key: 'alerts',
      icon: 'bellFill',
      iconClass: 'bg-status-info-bg text-status-info-fg',
      title: copy.feature2Title,
      desc: copy.feature2Desc,
    },
    {
      key: 'audit',
      icon: 'shieldCheck',
      iconClass: 'bg-status-good-bg text-status-good-fg',
      title: copy.feature3Title,
      desc: copy.feature3Desc,
    },
  ];

  const quickLinks = [
    { href: '/smartphones', label: t('pillSmartphones') },
    { href: '/laptops', label: t('pillLaptops') },
    { href: '/merchants', label: t('pillMerchants') },
    { href: '/watchlist', label: t('pillWatchlist') },
  ] as const;

  const modeTabs: ReadonlyArray<{
    id: RateAuthMode;
    href: string;
    label: string;
  }> = [
    { id: 'login', href: loginHref, label: t('tabLogin') },
    { id: 'register', href: registerHref, label: t('tabRegister') },
    { id: 'two-factor-auth', href: otpHref, label: t('tabOtp') },
    { id: 'forgot-password', href: forgotHref, label: t('tabReset') },
  ];

  return (
    <section className="bg-canvas py-[32px]! sm:py-[48px]!">
      <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px] lg:py-[16px]">
        <div className="grid grid-cols-1 items-stretch gap-[24px] lg:grid-cols-12">
          {/* Left Column: Rate.vn Trust & Security Architecture */}
          <div className="order-[2] flex lg:order-[1] lg:col-span-6">
            <Card className="rate-surface-dark rate-ink-on-dark flex w-full flex-col justify-between">
              <CardContent className="flex h-full flex-col justify-between p-[24px] sm:p-[28px] xl:p-[40px]">
                <div>
                  <Badge variant="brand" className="mb-[12px]">
                    <RouteUiIcon
                      name="shieldLockFill"
                      className="shrink-0 text-ink-primary"
                      aria-hidden="true"
                    />
                    <span>{copy.badge}</span>
                  </Badge>
                  <h1 className="mt-[0px]! mb-[12px]! text-[26px]! leading-[1.2]! font-bold! text-fg-primary! sm:text-[30px]!">
                    {copy.trustTitle}
                  </h1>
                  <p className="mt-[0px]! mb-[24px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
                    {copy.trustSubtitle}
                  </p>

                  <div className="flex flex-col gap-[12px]">
                    {trustFeatures.map(
                      ({ key, icon, iconClass, title, desc }) => (
                        <div
                          key={key}
                          className="flex items-start gap-[12px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]"
                        >
                          <div
                            className={`flex h-[36px] w-[36px] shrink-0 items-center justify-center rounded-[8px] ${iconClass}`}
                          >
                            <RouteUiIcon name={icon} aria-hidden="true" />
                          </div>
                          <div className="min-w-0">
                            <div className="mb-[2px] text-[15px] font-semibold text-fg-primary">
                              {title}
                            </div>
                            <div className="text-[13px] leading-[1.5] text-fg-secondary">
                              {desc}
                            </div>
                          </div>
                        </div>
                      )
                    )}
                  </div>
                </div>

                <div className="mt-[24px] flex flex-wrap gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[16px]">
                  {quickLinks.map((item) => (
                    <Button
                      key={item.href}
                      variant="outline"
                      size="sm"
                      wrap
                      asChild
                    >
                      <IntentLink href={item.href}>{item.label}</IntentLink>
                    </Button>
                  ))}
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Right Column: Interactive Supabase Auth Form */}
          <div className="order-[1] flex lg:order-[2] lg:col-span-6">
            <Card className="w-full">
              <CardContent className="p-[24px] sm:p-[28px] xl:p-[40px]">
                {/* Mode Switcher Tabs */}
                <div className="mb-[20px] flex flex-wrap gap-[8px] border-b-[1px] border-solid border-border-subtle pb-[16px]">
                  {modeTabs.map((tab) => {
                    const isActive = mode === tab.id;
                    return (
                      <Button
                        key={tab.id}
                        variant={isActive ? 'primary' : 'outline'}
                        size="sm"
                        wrap
                        asChild
                      >
                        <IntentLink
                          href={tab.href}
                          aria-current={isActive ? 'page' : undefined}
                        >
                          {tab.label}
                        </IntentLink>
                      </Button>
                    );
                  })}
                </div>

                <h2 className="mt-[0px]! mb-[8px]! text-[22px]! leading-[1.3]! font-bold! text-fg-primary! sm:text-[24px]!">
                  {headingTitle}
                </h2>
                <p className="mt-[0px]! mb-[20px]! text-[14px]! leading-[1.5]! text-fg-secondary!">
                  {headingSub}
                </p>

                {errorMessage && (
                  <div
                    className="mb-[16px] flex items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[12px] py-[10px] text-[13px] font-medium text-status-bad-fg"
                    role="alert"
                  >
                    <RouteUiIcon
                      name="exclamationTriangleFill"
                      className="shrink-0"
                      aria-hidden="true"
                    />
                    <span>{errorMessage}</span>
                  </div>
                )}

                {successMessage && (
                  <div
                    className="mb-[16px] flex items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-status-good-fg/35 bg-status-good-bg px-[12px] py-[10px] text-[13px] font-medium text-status-good-fg"
                    role="status"
                  >
                    <RouteUiIcon
                      name="checkCircleFill"
                      className="shrink-0"
                      aria-hidden="true"
                    />
                    <span>{successMessage}</span>
                  </div>
                )}

                <form
                  onSubmit={handleSubmit}
                  className="flex flex-col gap-[16px]"
                >
                  {mode === 'register' && (
                    <div>
                      <label
                        htmlFor="rate-auth-fullname"
                        className="mb-[6px] flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary"
                      >
                        <RouteUiIcon
                          name="personFill"
                          className="shrink-0 text-ink-primary"
                          aria-hidden="true"
                        />
                        <span>{copy.fullNameLabel}</span>
                      </label>
                      <Input
                        id="rate-auth-fullname"
                        type="text"
                        autoComplete="name"
                        placeholder={copy.fullNamePlaceholder}
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        required
                      />
                    </div>
                  )}

                  <div>
                    <label
                      htmlFor="rate-auth-email"
                      className="mb-[6px] flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary"
                    >
                      <RouteUiIcon
                        name="envelopeFill"
                        className="shrink-0 text-ink-primary"
                        aria-hidden="true"
                      />
                      <span>{copy.emailLabel}</span>
                    </label>
                    <Input
                      id="rate-auth-email"
                      type="email"
                      autoComplete="email"
                      placeholder={copy.emailPlaceholder}
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      required
                    />
                  </div>

                  {(mode === 'login' || mode === 'register') && (
                    <div>
                      <div className="mb-[6px] flex flex-wrap items-center justify-between gap-[8px]">
                        <label
                          htmlFor="rate-auth-password"
                          className="mb-[0px] flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary"
                        >
                          <RouteUiIcon
                            name="lockFill"
                            className="shrink-0 text-ink-primary"
                            aria-hidden="true"
                          />
                          <span>{copy.passwordLabel}</span>
                        </label>
                        {mode === 'login' && (
                          <IntentLink
                            href={forgotHref}
                            data-slot="link"
                            className="text-[13px] font-medium text-ink-primary no-underline hover:text-brand-hover hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                          >
                            {copy.forgotLink}
                          </IntentLink>
                        )}
                      </div>
                      <Input
                        id="rate-auth-password"
                        type="password"
                        autoComplete={
                          mode === 'login' ? 'current-password' : 'new-password'
                        }
                        placeholder={copy.passwordPlaceholder}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        minLength={PASSWORD_MIN_LENGTH}
                        required
                      />
                    </div>
                  )}

                  {mode === 'register' && (
                    <div>
                      <label
                        htmlFor="rate-auth-confirm"
                        className="mb-[6px] flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary"
                      >
                        <RouteUiIcon
                          name="keyFill"
                          className="shrink-0 text-ink-primary"
                          aria-hidden="true"
                        />
                        <span>{copy.confirmPasswordLabel}</span>
                      </label>
                      <Input
                        id="rate-auth-confirm"
                        type="password"
                        autoComplete="new-password"
                        placeholder={copy.confirmPasswordPlaceholder}
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        minLength={PASSWORD_MIN_LENGTH}
                        required
                      />
                    </div>
                  )}

                  {mode === 'two-factor-auth' && (
                    <div>
                      <div className="mb-[6px] flex flex-wrap items-center justify-between gap-[8px]">
                        <label
                          htmlFor="rate-auth-otp"
                          className="mb-[0px] flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary"
                        >
                          <RouteUiIcon
                            name="keyFill"
                            className="shrink-0 text-ink-primary"
                            aria-hidden="true"
                          />
                          <span>{copy.otpLabel}</span>
                        </label>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          wrap
                          onClick={handleSendOtpCode}
                          disabled={loading || !sanitizeAuthEmail(email)}
                          className="h-auto! min-h-[24px]! px-[6px]! py-[4px]! text-[13px]! font-medium text-ink-primary hover:text-brand-hover"
                        >
                          {copy.sendMagicOtpBtn}
                        </Button>
                      </div>
                      <Input
                        id="rate-auth-otp"
                        type="text"
                        autoComplete="one-time-code"
                        inputMode="numeric"
                        maxLength={8}
                        className="rate-mono text-center text-[18px] font-bold tracking-[0.2em]"
                        placeholder={copy.otpPlaceholder}
                        value={otpToken}
                        onChange={(e) => setOtpToken(e.target.value)}
                      />
                    </div>
                  )}

                  <Button
                    type="submit"
                    variant="primary"
                    disabled={loading}
                    wrap
                    className="mt-[8px] w-full"
                  >
                    <span>
                      {loading
                        ? copy.submitting
                        : mode === 'login'
                          ? copy.loginBtn
                          : mode === 'register'
                            ? copy.registerBtn
                            : mode === 'forgot-password'
                              ? copy.forgotBtn
                              : sanitizeAuthOtp(otpToken)
                                ? copy.otpVerifyBtn
                                : copy.sendMagicOtpBtn}
                    </span>
                    <RouteUiIcon name="arrowRight" aria-hidden="true" />
                  </Button>
                </form>

                <div className="mt-[24px] flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[16px] text-[13px]">
                  {mode === 'login' ? (
                    <>
                      <IntentLink
                        href={registerHref}
                        data-slot="link"
                        className="font-semibold text-fg-primary no-underline hover:text-ink-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                      >
                        {copy.switchToRegister}
                      </IntentLink>
                      <IntentLink
                        href={otpHref}
                        data-slot="link"
                        className="text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                      >
                        {copy.otpLink}
                      </IntentLink>
                    </>
                  ) : (
                    <IntentLink
                      href={loginHref}
                      data-slot="link"
                      className="font-semibold text-fg-primary no-underline hover:text-ink-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                    >
                      {copy.switchToLogin}
                    </IntentLink>
                  )}
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </section>
  );
}
