/**
 * WordPress admin tools — site management beyond content.
 *
 * Manages pages, plugins, settings, and provides a raw API escape hatch.
 * Uses the same WP_SITES config as wordpress.ts.
 */

import type { Tool } from "../types.js";
import { resolveSite, resolveSiteRaw, wpFetch } from "./wp-client.js";

// ---------------------------------------------------------------------------
// wp_pages — list and manage pages
// ---------------------------------------------------------------------------

export const wpPagesTool: Tool = {
  name: "wp_pages",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "wp_pages",
      description: `List WordPress pages. Returns page IDs, titles, statuses, and links.

USE WHEN:
- To find pages on a site (About, Contact, etc.)
- To get a page ID before changing or removing the page
- To check what pages exist

DO NOT USE WHEN:
- You want to create or change a page: this tool only lists, and wp_publish writes posts only — use wp_raw_api when it is among your tools (path "/wp/v2/pages" to create, "/wp/v2/pages/<id>" to change).
- You want blog posts: this tool lists pages only — use wp_list_posts when it is among your tools.
- You need more than one batch: this tool has no page parameter and returns only the first per_page results (20 by default).`,
      parameters: {
        type: "object",
        properties: {
          site: { type: "string", description: "Site alias." },
          status: {
            type: "string",
            enum: ["publish", "draft", "pending", "private", "any"],
            description: 'Filter by status. Default: "any".',
          },
          search: {
            type: "string",
            description: "Search term to filter pages.",
          },
          per_page: {
            type: "integer",
            description: "Results per page (max 100). Default: 20.",
          },
        },
        required: [],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = resolveSite(args.site as string | undefined);
    if (typeof resolved === "string")
      return JSON.stringify({ error: resolved });

    const params = new URLSearchParams({
      status: (args.status as string) ?? "any",
      per_page: String((args.per_page as number) ?? 20),
      orderby: "menu_order",
      order: "asc",
    });
    if (args.search) params.set("search", args.search as string);

    const { status, data } = await wpFetch(resolved, `/pages?${params}`);

    if (status >= 200 && status < 300 && Array.isArray(data)) {
      const items = data.map((p: Record<string, unknown>) => ({
        id: p.id,
        title: (p.title as Record<string, string>)?.rendered ?? "",
        status: p.status,
        slug: p.slug,
        link: p.link,
        parent: p.parent,
        menu_order: p.menu_order,
      }));
      return JSON.stringify({
        success: true,
        site: resolved.name,
        count: items.length,
        pages: items,
      });
    }
    return JSON.stringify({
      error: `wp_pages: the site did not return a list of pages (HTTP ${status})`,
      site: resolved.name,
      http_status: status,
      body: data,
    });
  },
};

// ---------------------------------------------------------------------------
// wp_plugins — list, activate, deactivate, install plugins
// ---------------------------------------------------------------------------

export const wpPluginsTool: Tool = {
  name: "wp_plugins",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  requiresConfirmation: true,
  riskTier: "medium",
  definition: {
    type: "function",
    function: {
      name: "wp_plugins",
      description: `Manage WordPress plugins — list, activate, deactivate, or install.

USE WHEN:
- To check what plugins are installed on a site
- To activate/deactivate a plugin
- To install a plugin from the WordPress.org repository (by slug)

WORKFLOW for GA4 / script injection:
1. Call wp_plugins action="list" to check if a header scripts plugin exists
2. If not: wp_plugins action="install" slug="insert-headers-and-footers" (or "wpcode-insert-headers-and-footers")
3. wp_plugins action="activate" plugin="<plugin_file>" (use the "plugin" field from the list)
4. Use wp_raw_api when it is among your tools to configure the plugin's settings (each plugin stores its options differently)

COMMON PLUGINS for script injection:
- "insert-headers-and-footers" (WPCode) — stores header scripts in wp_option "ihaf_insert_header"
- "header-footer-code-manager" — stores in custom post type

DO NOT USE WHEN:
- You want a plugin installed but left off: install here also activates it — run deactivate afterwards if it must stay off.
- You want a plugin removed or updated: this tool has no delete, uninstall or update action; deactivate only turns it off.`,
      parameters: {
        type: "object",
        properties: {
          site: { type: "string", description: "Site alias." },
          action: {
            type: "string",
            enum: ["list", "activate", "deactivate", "install"],
            description: "Action to perform.",
          },
          plugin: {
            type: "string",
            description:
              'Plugin identifier for activate/deactivate — the "plugin" field from the list response (e.g. "akismet/akismet.php").',
          },
          slug: {
            type: "string",
            description:
              'Plugin slug for install — the WordPress.org slug (e.g. "insert-headers-and-footers").',
          },
          search: {
            type: "string",
            description: "Search term when action is list.",
          },
        },
        required: ["action"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = resolveSite(args.site as string | undefined);
    if (typeof resolved === "string")
      return JSON.stringify({ error: resolved });

    const action = args.action as string;

    if (action === "list") {
      return listPluginsAction(resolved, args);
    }

    if (action === "activate" || action === "deactivate") {
      const plugin = args.plugin as string;
      if (!plugin)
        return JSON.stringify({
          error: 'Missing "plugin" parameter (e.g. "akismet/akismet.php").',
        });
      const newStatus = action === "activate" ? "active" : "inactive";
      const { status, data } = await wpFetch(
        resolved,
        `/plugins/${encodeURIComponent(plugin)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: newStatus }),
        },
      );
      if (status >= 200 && status < 300) {
        const d = data as Record<string, unknown>;
        return JSON.stringify({
          success: true,
          site: resolved.name,
          plugin: d.plugin,
          status: d.status,
        });
      }
      return JSON.stringify({
        error: `wp_plugins ${action}: the site answered HTTP ${status}`,
        site: resolved.name,
        http_status: status,
        body: data,
      });
    }

    if (action === "install") {
      const slug = args.slug as string;
      if (!slug)
        return JSON.stringify({
          error:
            'Missing "slug" parameter (e.g. "insert-headers-and-footers").',
        });
      const { status, data } = await wpFetch(resolved, `/plugins`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug, status: "active" }),
      });
      if (status >= 200 && status < 300) {
        const d = data as Record<string, unknown>;
        return JSON.stringify({
          success: true,
          site: resolved.name,
          plugin: d.plugin,
          status: d.status,
          name: d.name,
        });
      }
      return JSON.stringify({
        error: `wp_plugins install: the site answered HTTP ${status}`,
        site: resolved.name,
        http_status: status,
        body: data,
      });
    }

    return JSON.stringify({
      error: `Unknown action: ${action}`,
    });
  },
};

/** wp_plugins action "list": the site's plugins (optionally filtered by search), or the error envelope. */
async function listPluginsAction(
  resolved: Exclude<ReturnType<typeof resolveSite>, string>,
  args: Record<string, unknown>,
): Promise<string> {
  const params = new URLSearchParams();
  if (args.search) params.set("search", args.search as string);
  const { status, data } = await wpFetch(resolved, `/plugins?${params}`);
  if (status >= 200 && status < 300 && Array.isArray(data)) {
    const items = data.map((p: Record<string, unknown>) => ({
      plugin: p.plugin,
      name: (p.name as string) ?? "",
      status: p.status,
      version: (p.version as string) ?? "",
      description:
        typeof p.description === "object"
          ? ((p.description as Record<string, string>)?.raw ?? "").slice(
              0,
              100,
            )
          : String(p.description ?? "").slice(0, 100),
    }));
    return JSON.stringify({
      success: true,
      site: resolved.name,
      count: items.length,
      plugins: items,
    });
  }
  return JSON.stringify({
    error: `wp_plugins list: the site did not return a list of plugins (HTTP ${status})`,
    site: resolved.name,
    http_status: status,
    body: data,
  });
}

// ---------------------------------------------------------------------------
// wp_settings — read and update core site settings
// ---------------------------------------------------------------------------

export const wpSettingsTool: Tool = {
  name: "wp_settings",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "wp_settings",
      description: `Read WordPress site settings (title, tagline, URL, timezone, etc.) or update the title and tagline.

USE WHEN:
- To check or change the site title, tagline, or description
- To verify the site URL or admin email
- To check the timezone or date/time format

For reading, call without any update fields. For updating, include the fields to change.

DO NOT USE WHEN:
- You want to change the URL, admin email, timezone, date format or language: this tool updates only the title and tagline — use wp_raw_api when it is among your tools (path "/wp/v2/settings").
- You need a setting outside title, tagline, URL, email, timezone, date and time format, language and posts per page: this tool returns only those.`,
      parameters: {
        type: "object",
        properties: {
          site: { type: "string", description: "Site alias." },
          title: { type: "string", description: "Site title to set." },
          description: {
            type: "string",
            description: "Site tagline/description to set.",
          },
        },
        required: [],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = resolveSite(args.site as string | undefined);
    if (typeof resolved === "string")
      return JSON.stringify({ error: resolved });

    const updates: Record<string, unknown> = {};
    if (args.title !== undefined) updates.title = args.title;
    if (args.description !== undefined) updates.description = args.description;

    const hasUpdates = Object.keys(updates).length > 0;

    const { status, data } = await wpFetch(
      resolved,
      `/settings`,
      hasUpdates
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(updates),
          }
        : {},
    );

    if (status >= 200 && status < 300) {
      const d = data as Record<string, unknown>;
      return JSON.stringify({
        success: true,
        site: resolved.name,
        action: hasUpdates ? "updated" : "read",
        settings: {
          title: d.title,
          description: d.description,
          url: d.url,
          email: d.email,
          timezone: d.timezone_string,
          date_format: d.date_format,
          time_format: d.time_format,
          language: d.language,
          posts_per_page: d.posts_per_page,
        },
      });
    }
    return JSON.stringify({
      error: `wp_settings ${hasUpdates ? "update" : "read"}: the site answered HTTP ${status}`,
      site: resolved.name,
      http_status: status,
      body: data,
    });
  },
};

// ---------------------------------------------------------------------------
// wp_delete — delete posts, pages, or media
// ---------------------------------------------------------------------------

export const wpDeleteTool: Tool = {
  name: "wp_delete",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  requiresConfirmation: true,
  definition: {
    type: "function",
    function: {
      name: "wp_delete",
      description: `Delete a WordPress post, page, or media item by ID.

USE WHEN:
- User EXPLICITLY asks to remove a post, page, or uploaded image
- Cleaning up test content the user identifies by name/ID

DO NOT USE unless the user specifically requested deletion. "Clean up" or "organize" does NOT mean delete.

By default sends to trash (recoverable). Use force=true only when user says "permanently delete".

AFTER DELETING: Report what was deleted (title, type, ID) and whether it went to trash or was permanent.`,
      parameters: {
        type: "object",
        properties: {
          site: { type: "string", description: "Site alias." },
          id: { type: "integer", description: "ID of the item to delete." },
          type: {
            type: "string",
            enum: ["posts", "pages", "media"],
            description: 'Content type. Default: "posts".',
          },
          force: {
            type: "boolean",
            description: "Permanently delete (bypass trash). Default: false.",
          },
        },
        required: ["id"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = resolveSite(args.site as string | undefined);
    if (typeof resolved === "string")
      return JSON.stringify({ error: resolved });

    const id = args.id as number;
    const type = (args.type as string) ?? "posts";
    const force = (args.force as boolean) ?? false;

    const params = force ? "?force=true" : "";
    const { status, data } = await wpFetch(
      resolved,
      `/${type}/${id}${params}`,
      {
        method: "DELETE",
      },
    );

    if (status >= 200 && status < 300) {
      const d = data as Record<string, unknown>;
      return JSON.stringify({
        success: true,
        site: resolved.name,
        deleted_id: id,
        type,
        trashed: !force,
        title: (d.title as Record<string, string>)?.rendered ?? "",
      });
    }
    return JSON.stringify({
      error: `wp_delete: the site answered HTTP ${status}`,
      site: resolved.name,
      http_status: status,
      body: data,
    });
  },
};

// ---------------------------------------------------------------------------
// wp_raw_api — escape hatch for any WP REST endpoint
// ---------------------------------------------------------------------------

export const wpRawApiTool: Tool = {
  name: "wp_raw_api",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  requiresConfirmation: true,
  riskTier: "medium",
  definition: {
    type: "function",
    function: {
      name: "wp_raw_api",
      description: `Call any WordPress REST API endpoint directly. This is the escape hatch for
operations not covered by specific wp_* tools.

USE WHEN:
- You need to call a plugin's custom REST endpoint
- You need to read/write wp_options (via a plugin that exposes them)
- You need to manage widgets, menus, or other less-common resources
- You need to configure a plugin's settings after installing it

EXAMPLES:
- List widgets: method="GET" path="/wp/v2/widgets"
- List widget areas: method="GET" path="/wp/v2/sidebars"
- Create widget: method="POST" path="/wp/v2/widgets" body={"sidebar":"wp_head","instance":{"content":"<script>...</script>"}}
- Read options (if exposed): method="GET" path="/wp/v2/settings"
- Call plugin endpoint: method="POST" path="/wpcode/v1/snippet" body={...}

The path is appended to the site's /wp-json/ base URL.

Any other tool named in this description or its parameters is usable only when it is among your tools.

DO NOT USE WHEN:
- You want to create or update a post: this tool skips wp_publish's read-before-write and content-loss checks — use wp_publish.
- You want to upload an image: this tool sends JSON bodies only, never a file — use wp_media_upload.
- You need a post's full HTML: answers over 3000 characters are cut here — use wp_read_post.`,
      parameters: {
        type: "object",
        properties: {
          site: { type: "string", description: "Site alias." },
          method: {
            type: "string",
            enum: ["GET", "POST", "PUT", "PATCH", "DELETE"],
            description: 'HTTP method. Default: "GET".',
          },
          path: {
            type: "string",
            description:
              'REST API path after /wp-json/ (e.g. "/wp/v2/widgets", "/wpcode/v1/snippets"). Include leading slash.',
          },
          body: {
            type: "object",
            description: "JSON body for POST/PUT/PATCH requests.",
          },
          query: {
            type: "object",
            description: "Query parameters as key-value pairs.",
          },
        },
        required: ["path"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = resolveSiteRaw(args.site as string | undefined);
    if (typeof resolved === "string")
      return JSON.stringify({ error: resolved });

    const method = (args.method as string) ?? "GET";
    const path = args.path as string;
    const body = args.body as Record<string, unknown> | undefined;
    const query = args.query as Record<string, string> | undefined;

    let fullPath = path;
    if (query) {
      const params = new URLSearchParams(query);
      fullPath += `?${params}`;
    }

    const options: RequestInit = { method };
    if (body && ["POST", "PUT", "PATCH"].includes(method)) {
      options.headers = { "Content-Type": "application/json" };
      options.body = JSON.stringify(body);
    }

    const { status, data } = await wpFetch(
      {
        baseUrl: `${resolved.siteUrl}/wp-json`,
        authHeader: resolved.authHeader,
      },
      fullPath,
      options,
    );

    const payload =
      typeof data === "string"
        ? data.slice(0, 3000)
        : JSON.stringify(data).length > 3000
          ? JSON.stringify(data).slice(0, 3000) + "...(truncated)"
          : data;
    if (status < 200 || status >= 300) {
      // A POST answered with 5xx may still have been saved: a retry can make a second item.
      return JSON.stringify({
        error:
          `wp_raw_api: the site answered HTTP ${status}` +
          (/^post$/i.test(method) && status >= 500
            ? ". The site may have saved it anyway: check the site before trying again."
            : ""),
        site: resolved.name,
        http_status: status,
        body: payload,
      });
    }
    return JSON.stringify({
      success: true,
      site: resolved.name,
      http_status: status,
      data: payload,
    });
  },
};
