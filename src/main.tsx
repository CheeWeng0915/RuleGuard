import { Devvit, SettingScope } from '@devvit/public-api';

Devvit.configure({
  redditAPI: true,
  redis: true,
});

const SETTINGS = {
  bannedKeywords: 'ruleguard-banned-keywords',
  minimumTitleLength: 'ruleguard-minimum-title-length',
  requirePostFlair: 'ruleguard-require-post-flair',
  warningCommentMessage: 'ruleguard-warning-comment-message',
} as const;

const REDIS_KEYS = {
  recentIndex: 'ruleguard:flagged-posts',
  postToEvent: 'ruleguard:post-to-event',
  auditIndex: 'ruleguard:audit-log',
} as const;

const MAX_RECENT_EVENTS = 100;
const MAX_AUDIT_EVENTS = 200;
const DEFAULT_WARNING_MESSAGE =
  'Hi u/{author}, RuleGuard found possible posting-rule issues:\n\n{rules}\n\nA moderator will review this shortly.';

type RuleConfig = {
  bannedKeywords: string[];
  minimumTitleLength: number;
  requirePostFlair: boolean;
  warningCommentMessage: string;
};

type RuleFailure = {
  code: 'title_length' | 'banned_keyword' | 'missing_flair';
  message: string;
};

type FlaggedPostEvent = {
  id: string;
  postId: string;
  postTitle: string;
  authorName: string;
  permalink: string;
  failures: RuleFailure[];
  createdAt: string;
  warningCommentId?: string;
  warningError?: string;
  ignoredAt?: string;
  ignoredBy?: string;
};

type LoosePost = {
  id?: string;
  title?: string;
  selftext?: string;
  body?: string;
  text?: string;
  authorName?: string;
  permalink?: string;
  url?: string;
  linkFlairText?: string;
  flairText?: string;
  postFlairText?: string;
  linkFlairTemplateId?: string;
  flair?: string | { text?: string; templateId?: string };
  author?: string | { name?: string; username?: string };
};

type AuditAction = 'flagged' | 'clean' | 'ignored' | 'already_flagged' | 'skipped_ignored' | 'comment_failed';

type AuditLogEntry = {
  id: string;
  action: AuditAction;
  postId: string;
  postTitle: string;
  createdAt: string;
  actorName: string;
  details: string;
  eventId?: string;
};

type ScanPostResult =
  | { status: 'flagged'; event: FlaggedPostEvent }
  | { status: 'clean' }
  | { status: 'ignored'; ignoredAt: string }
  | { status: 'already_flagged'; eventId: string };

Devvit.addSettings([
  {
    type: 'paragraph',
    name: SETTINGS.bannedKeywords,
    label: 'RuleGuard: banned keywords, separated by commas or new lines',
    scope: SettingScope.Installation,
  },
  {
    type: 'number',
    name: SETTINGS.minimumTitleLength,
    label: 'RuleGuard: minimum post title length',
    scope: SettingScope.Installation,
    onValidate: ({ value }) => {
      if (typeof value === 'number' && value < 0) {
        return 'Minimum title length cannot be negative.';
      }
      return undefined;
    },
  },
  {
    type: 'boolean',
    name: SETTINGS.requirePostFlair,
    label: 'RuleGuard: require post flair',
    scope: SettingScope.Installation,
  },
  {
    type: 'paragraph',
    name: SETTINGS.warningCommentMessage,
    label: 'RuleGuard: warning comment message. Supports {author}, {rules}, and {postTitle}.',
    scope: SettingScope.Installation,
  },
]);

const recentFlagsForm = Devvit.createForm(
  (data: { [key: string]: unknown }) => ({
    title: 'RuleGuard recent flagged posts',
    description: 'Latest posts that failed RuleGuard checks.',
    acceptLabel: 'Close',
    fields: [
      {
        type: 'paragraph',
        name: 'summary',
        label: 'Recent flags',
        defaultValue: normalizeText(data.summary),
        disabled: true,
        lineHeight: 12,
      },
    ],
  }),
  () => {}
);

Devvit.addTrigger({
  event: 'PostSubmit',
  onEvent: async (event, context) => {
    const post = (event as { post?: LoosePost }).post;
    if (!post?.id) {
      console.log('RuleGuard skipped a PostSubmit event without a post id.');
      return;
    }

    const result = await scanPost(post, context, 'auto');
    if (result.status === 'flagged') {
      console.log(
        `RuleGuard flagged ${post.id}: ${result.event.failures.map((failure) => failure.message).join('; ')}`
      );
    } else if (result.status === 'already_flagged') {
      console.log(`RuleGuard already logged ${post.id} as ${result.eventId}; skipping duplicate trigger.`);
    } else if (result.status === 'ignored') {
      console.log(`RuleGuard skipped ignored post ${post.id}.`);
    }
  },
});

Devvit.addMenuItem({
  label: 'RuleGuard: View recent flagged posts',
  location: 'subreddit',
  forUserType: 'moderator',
  onPress: async (_event, context) => {
    const recentEvents = await getRecentFlaggedEvents(context, 10);
    if (recentEvents.length === 0) {
      context.ui.showToast('RuleGuard has no recent flagged posts.');
      return;
    }

    context.ui.showForm(recentFlagsForm, {
      summary: formatFlaggedEventsForMods(recentEvents),
    });
  },
});

Devvit.addMenuItem({
  label: 'RuleGuard: Scan this post now',
  location: 'post',
  forUserType: 'moderator',
  onPress: async (event, context) => {
    const post = await context.reddit.getPostById(event.targetId);
    const result = await scanPost(post, context, 'manual');

    if (result.status === 'flagged') {
      context.ui.showToast(`RuleGuard flagged this post: ${formatFailureList(result.event.failures)}`);
      return;
    }

    if (result.status === 'already_flagged') {
      context.ui.showToast('RuleGuard already flagged this post.');
      return;
    }

    if (result.status === 'ignored') {
      context.ui.showToast('RuleGuard is ignoring this post.');
      return;
    }

    context.ui.showToast('RuleGuard scan passed. No issues found.');
  },
});

Devvit.addMenuItem({
  label: 'RuleGuard: Ignore warning',
  location: 'post',
  forUserType: 'moderator',
  onPress: async (event, context) => {
    const postId = event.targetId;
    const ignoredAt = new Date().toISOString();
    const moderatorName = (await context.reddit.getCurrentUsername()) ?? 'unknown';
    const eventId = await context.redis.hGet(REDIS_KEYS.postToEvent, postId);

    await context.redis.set(ignoreKey(postId), JSON.stringify({ ignoredAt, ignoredBy: moderatorName }));

    if (eventId) {
      const storedEvent = await getFlaggedEvent(context, eventId);
      if (storedEvent) {
        storedEvent.ignoredAt = ignoredAt;
        storedEvent.ignoredBy = moderatorName;
        await context.redis.set(eventKey(eventId), JSON.stringify(storedEvent));
      }
      await context.redis.zRem(REDIS_KEYS.recentIndex, [eventId]);
      await storeAuditEntry(context, {
        action: 'ignored',
        actorName: moderatorName,
        details: 'Moderator ignored an existing RuleGuard warning.',
        eventId,
        postId,
        postTitle: storedEvent?.postTitle ?? postId,
      });
      context.ui.showToast('RuleGuard warning ignored for this post.');
      return;
    }

    await storeAuditEntry(context, {
      action: 'ignored',
      actorName: moderatorName,
      details: 'Moderator pre-ignored this post before a RuleGuard event existed.',
      postId,
      postTitle: postId,
    });
    context.ui.showToast('RuleGuard will ignore this post if it is checked again.');
  },
});

async function scanPost(
  post: LoosePost,
  context: Pick<Devvit.Context, 'reddit' | 'redis' | 'settings'>,
  source: 'auto' | 'manual'
): Promise<ScanPostResult> {
  if (!post.id) {
    throw new Error('RuleGuard cannot scan a post without an id.');
  }

  const actorName = source === 'manual' ? (await context.reddit.getCurrentUsername()) ?? 'unknown' : 'RuleGuard';
  const ignored = await getIgnoredMarker(context, post.id);
  if (ignored) {
    await storeAuditEntry(context, {
      action: 'skipped_ignored',
      actorName,
      details: `Skipped scan because the post is ignored since ${ignored.ignoredAt}.`,
      postId: post.id,
      postTitle: normalizeText(post.title) || post.id,
    });
    return { status: 'ignored', ignoredAt: ignored.ignoredAt };
  }

  const existingEventId = await context.redis.hGet(REDIS_KEYS.postToEvent, post.id);
  if (existingEventId) {
    await storeAuditEntry(context, {
      action: 'already_flagged',
      actorName,
      details: 'Skipped duplicate warning because the post already has a RuleGuard event.',
      eventId: existingEventId,
      postId: post.id,
      postTitle: normalizeText(post.title) || post.id,
    });
    return { status: 'already_flagged', eventId: existingEventId };
  }

  const config = await readConfig(context);
  const failures = evaluatePost(post, config);
  if (failures.length === 0) {
    await storeAuditEntry(context, {
      action: 'clean',
      actorName,
      details: 'Post passed RuleGuard checks.',
      postId: post.id,
      postTitle: normalizeText(post.title) || post.id,
    });
    return { status: 'clean' };
  }

  const warningText = buildWarningComment(config.warningCommentMessage, post, failures);
  const flaggedEvent = createFlaggedEvent(post, failures);

  try {
    const comment = await context.reddit.submitComment({
      id: post.id,
      text: warningText,
    });
    flaggedEvent.warningCommentId = comment.id;
  } catch (error) {
    flaggedEvent.warningError = error instanceof Error ? error.message : String(error);
    await storeAuditEntry(context, {
      action: 'comment_failed',
      actorName,
      details: `Could not leave warning comment: ${flaggedEvent.warningError}`,
      eventId: flaggedEvent.id,
      postId: post.id,
      postTitle: flaggedEvent.postTitle,
    });
    console.error(`RuleGuard could not comment on ${post.id}: ${flaggedEvent.warningError}`);
  }

  await storeFlaggedEvent(context, flaggedEvent);
  await storeAuditEntry(context, {
    action: 'flagged',
    actorName,
    details: formatFailureList(failures),
    eventId: flaggedEvent.id,
    postId: post.id,
    postTitle: flaggedEvent.postTitle,
  });

  return { status: 'flagged', event: flaggedEvent };
}

async function readConfig(context: Pick<Devvit.Context, 'settings'>): Promise<RuleConfig> {
  const settings = (await context.settings.getAll()) as Record<string, unknown>;

  return {
    bannedKeywords: parseKeywords(settings[SETTINGS.bannedKeywords]),
    minimumTitleLength: parseMinimumTitleLength(settings[SETTINGS.minimumTitleLength]),
    requirePostFlair: parseBoolean(settings[SETTINGS.requirePostFlair]),
    warningCommentMessage: parseWarningMessage(settings[SETTINGS.warningCommentMessage]),
  };
}

function evaluatePost(post: LoosePost, config: RuleConfig): RuleFailure[] {
  const title = normalizeText(post.title);
  const body = normalizeText(post.selftext ?? post.body ?? post.text);
  const searchableText = `${title}\n${body}`.toLowerCase();
  const failures: RuleFailure[] = [];

  if (config.minimumTitleLength > 0 && title.trim().length < config.minimumTitleLength) {
    failures.push({
      code: 'title_length',
      message: `Title is too short (${title.trim().length}/${config.minimumTitleLength} characters).`,
    });
  }

  const matchedKeyword = config.bannedKeywords.find((keyword) => searchableText.includes(keyword.toLowerCase()));
  if (matchedKeyword) {
    failures.push({
      code: 'banned_keyword',
      message: `Contains banned keyword: "${matchedKeyword}".`,
    });
  }

  if (config.requirePostFlair && !hasPostFlair(post)) {
    failures.push({
      code: 'missing_flair',
      message: 'Post flair is required but missing.',
    });
  }

  return failures;
}

function buildWarningComment(template: string, post: LoosePost, failures: RuleFailure[]): string {
  const rules = failures.map((failure) => `- ${failure.message}`).join('\n');
  return template
    .replaceAll('{author}', getAuthorName(post))
    .replaceAll('{rules}', rules)
    .replaceAll('{postTitle}', normalizeText(post.title));
}

function createFlaggedEvent(post: LoosePost, failures: RuleFailure[]): FlaggedPostEvent {
  const now = Date.now();
  const postId = post.id ?? `unknown-${now}`;

  return {
    id: `${now}:${postId}`,
    postId,
    postTitle: normalizeText(post.title) || '(untitled post)',
    authorName: getAuthorName(post),
    permalink: getPostPermalink(post),
    failures,
    createdAt: new Date(now).toISOString(),
  };
}

async function storeFlaggedEvent(context: Pick<Devvit.Context, 'redis'>, flaggedEvent: FlaggedPostEvent): Promise<void> {
  const score = Date.parse(flaggedEvent.createdAt);

  await context.redis.set(eventKey(flaggedEvent.id), JSON.stringify(flaggedEvent));
  await context.redis.hSet(REDIS_KEYS.postToEvent, { [flaggedEvent.postId]: flaggedEvent.id });
  await context.redis.zAdd(REDIS_KEYS.recentIndex, { member: flaggedEvent.id, score });

  await trimSortedSet(context, REDIS_KEYS.recentIndex, MAX_RECENT_EVENTS);
}

async function storeAuditEntry(
  context: Pick<Devvit.Context, 'redis'>,
  entry: Omit<AuditLogEntry, 'createdAt' | 'id'>
): Promise<void> {
  const now = Date.now();
  const auditEntry: AuditLogEntry = {
    ...entry,
    id: `${now}:${entry.action}:${entry.postId}`,
    createdAt: new Date(now).toISOString(),
  };

  await context.redis.set(auditKey(auditEntry.id), JSON.stringify(auditEntry));
  await context.redis.zAdd(REDIS_KEYS.auditIndex, { member: auditEntry.id, score: now });
  await trimSortedSet(context, REDIS_KEYS.auditIndex, MAX_AUDIT_EVENTS);
}

async function trimSortedSet(context: Pick<Devvit.Context, 'redis'>, key: string, maxCount: number): Promise<void> {
  const count = await context.redis.zCard(key);
  if (count > maxCount) {
    await context.redis.zRemRangeByRank(key, 0, count - maxCount - 1);
  }
}

async function getRecentFlaggedEvents(
  context: Pick<Devvit.Context, 'redis'>,
  limit: number
): Promise<FlaggedPostEvent[]> {
  const range = await context.redis.zRange(REDIS_KEYS.recentIndex, -limit, -1);
  const eventIds = range.map((item) => item.member).reverse();
  if (eventIds.length === 0) {
    return [];
  }

  const rawEvents = await context.redis.mGet(eventIds.map(eventKey));
  return rawEvents
    .map(parseFlaggedEvent)
    .filter((item): item is FlaggedPostEvent => item !== undefined && item.ignoredAt === undefined);
}

async function getFlaggedEvent(
  context: Pick<Devvit.Context, 'redis'>,
  eventId: string
): Promise<FlaggedPostEvent | undefined> {
  return parseFlaggedEvent(await context.redis.get(eventKey(eventId)));
}

function parseFlaggedEvent(value: string | null | undefined): FlaggedPostEvent | undefined {
  if (!value) {
    return undefined;
  }

  try {
    return JSON.parse(value) as FlaggedPostEvent;
  } catch (error) {
    console.error(`RuleGuard could not parse stored event: ${String(error)}`);
    return undefined;
  }
}

async function getIgnoredMarker(
  context: Pick<Devvit.Context, 'redis'>,
  postId: string
): Promise<{ ignoredAt: string; ignoredBy?: string } | undefined> {
  const value = await context.redis.get(ignoreKey(postId));
  if (!value) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(value) as { ignoredAt?: unknown; ignoredBy?: unknown };
    if (typeof parsed.ignoredAt === 'string') {
      return {
        ignoredAt: parsed.ignoredAt,
        ignoredBy: typeof parsed.ignoredBy === 'string' ? parsed.ignoredBy : undefined,
      };
    }
  } catch {
    // Older RuleGuard versions stored the timestamp as a plain string.
  }

  return { ignoredAt: value };
}

function formatFlaggedEventsForMods(events: FlaggedPostEvent[]): string {
  return events
    .map((event, index) => {
      const lines = [
        `${index + 1}. ${event.postTitle}`,
        `Author: u/${event.authorName}`,
        `When: ${event.createdAt}`,
        `Post: ${event.permalink || event.postId}`,
        `Issues: ${formatFailureList(event.failures)}`,
      ];

      if (event.warningCommentId) {
        lines.push(`Warning comment: ${event.warningCommentId}`);
      }

      if (event.warningError) {
        lines.push(`Comment error: ${event.warningError}`);
      }

      return lines.join('\n');
    })
    .join('\n\n');
}

function formatFailureList(failures: RuleFailure[]): string {
  return failures.map((failure) => failure.message).join('; ');
}

function parseKeywords(value: unknown): string[] {
  const text = Array.isArray(value) ? value.join('\n') : normalizeText(value);
  return text
    .split(/[,\n]/)
    .map((keyword) => keyword.trim())
    .filter(Boolean);
}

function parseMinimumTitleLength(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(normalizeText(value), 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function parseBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }

  return normalizeText(value).toLowerCase() === 'true';
}

function parseWarningMessage(value: unknown): string {
  const message = normalizeText(value).trim();
  return message.length > 0 ? message : DEFAULT_WARNING_MESSAGE;
}

function hasPostFlair(post: LoosePost): boolean {
  if (typeof post.flair === 'string') {
    return post.flair.trim().length > 0;
  }

  const flairText =
    post.flair?.text ??
    post.flair?.templateId ??
    post.linkFlairText ??
    post.flairText ??
    post.postFlairText ??
    post.linkFlairTemplateId;

  return normalizeText(flairText).trim().length > 0;
}

function getAuthorName(post: LoosePost): string {
  if (typeof post.author === 'string') {
    return post.author || 'unknown';
  }

  return post.authorName ?? post.author?.username ?? post.author?.name ?? 'unknown';
}

function getPostPermalink(post: LoosePost): string {
  if (post.permalink?.startsWith('http')) {
    return post.permalink;
  }

  if (post.permalink) {
    return `https://www.reddit.com${post.permalink}`;
  }

  return post.url ?? '';
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function eventKey(eventId: string): string {
  return `ruleguard:event:${eventId}`;
}

function auditKey(auditId: string): string {
  return `ruleguard:audit:${auditId}`;
}

function ignoreKey(postId: string): string {
  return `ruleguard:ignored:${postId}`;
}

export default Devvit;
