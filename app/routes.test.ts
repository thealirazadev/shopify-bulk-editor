import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import type { RouteConfigEntry } from "@react-router/dev/routes";
import { describe, expect, it } from "vitest";

import routes from "./routes";

const APP_DIR = path.resolve(__dirname);

interface FlatRoute {
  id: string;
  parentId: string | null;
  path: string | null;
  index: boolean;
  file: string;
}

function flatten(entries: RouteConfigEntry[], parentId: string | null = null): FlatRoute[] {
  return entries.flatMap((entry) => {
    const id = entry.id ?? entry.file.replace(/\.tsx?$/, "");
    const own: FlatRoute = {
      id,
      parentId,
      path: entry.path ?? null,
      index: entry.index ?? false,
      file: entry.file,
    };
    return [own, ...flatten(entry.children ?? [], id)];
  });
}

// The manifest the file-based convention produced before the route list was
// written out by hand. Every id, URL segment, nesting and module stays the same.
const EXPECTED: FlatRoute[] = [
  {
    id: "routes/_index",
    parentId: null,
    path: null,
    index: true,
    file: "routes/_index/route.tsx",
  },
  {
    id: "routes/auth.login",
    parentId: null,
    path: "auth/login",
    index: false,
    file: "routes/auth.login/route.tsx",
  },
  { id: "routes/auth.$", parentId: null, path: "auth/*", index: false, file: "routes/auth.$.tsx" },
  {
    id: "routes/webhooks",
    parentId: null,
    path: "webhooks",
    index: false,
    file: "routes/webhooks.tsx",
  },
  { id: "routes/app", parentId: null, path: "app", index: false, file: "routes/app.tsx" },
  {
    id: "routes/app._index",
    parentId: "routes/app",
    path: null,
    index: true,
    file: "routes/app._index.tsx",
  },
  {
    id: "routes/app.edit-sets",
    parentId: "routes/app",
    path: "edit-sets",
    index: false,
    file: "routes/app.edit-sets.tsx",
  },
  {
    id: "routes/app.edits.new",
    parentId: "routes/app",
    path: "edits/new",
    index: false,
    file: "routes/app.edits.new.tsx",
  },
  {
    id: "routes/app.edits.$id",
    parentId: "routes/app",
    path: "edits/:id",
    index: false,
    file: "routes/app.edits.$id.tsx",
  },
  {
    id: "routes/app.import",
    parentId: "routes/app",
    path: "import",
    index: false,
    file: "routes/app.import.tsx",
  },
  {
    id: "routes/app.jobs._index",
    parentId: "routes/app",
    path: "jobs",
    index: true,
    file: "routes/app.jobs._index.tsx",
  },
  {
    id: "routes/app.jobs.$id",
    parentId: "routes/app",
    path: "jobs/:id",
    index: false,
    file: "routes/app.jobs.$id.tsx",
  },
  {
    id: "routes/app.jobs.$id.download",
    parentId: "routes/app.jobs.$id",
    path: "download",
    index: false,
    file: "routes/app.jobs.$id.download.tsx",
  },
];

const byId = (left: FlatRoute, right: FlatRoute) => left.id.localeCompare(right.id);

describe("route list", () => {
  const flat = flatten(routes);

  it("keeps every URL, id and nesting the file-based routes had", () => {
    expect([...flat].sort(byId)).toEqual([...EXPECTED].sort(byId));
  });

  it("points every route at a module that exists", () => {
    for (const route of flat) {
      expect(existsSync(path.join(APP_DIR, route.file)), route.file).toBe(true);
    }
  });

  it("routes every module in app/routes, so a new file is not silently unreachable", () => {
    const routesDir = path.join(APP_DIR, "routes");
    const modules = readdirSync(routesDir).map((name) =>
      statSync(path.join(routesDir, name)).isDirectory()
        ? `routes/${name}/route.tsx`
        : `routes/${name}`,
    );
    expect(modules.sort()).toEqual(flat.map((route) => route.file).sort());
  });
});
