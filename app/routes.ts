import { index, route, type RouteConfig } from "@react-router/dev/routes";

// Explicit route list. It reproduces what the flat file-route convention
// (app/routes/*) generated, with the same ids, URLs and nesting, so loaders,
// links and `useRouteLoaderData` ids are unchanged. A new file in app/routes
// must be added here; app/routes.test.ts fails until it is.
export default [
  index("routes/_index/route.tsx", { id: "routes/_index" }),
  route("auth/login", "routes/auth.login/route.tsx", { id: "routes/auth.login" }),
  route("auth/*", "routes/auth.$.tsx", { id: "routes/auth.$" }),
  route("webhooks", "routes/webhooks.tsx", { id: "routes/webhooks" }),

  route("app", "routes/app.tsx", { id: "routes/app" }, [
    index("routes/app._index.tsx", { id: "routes/app._index" }),
    route("edit-sets", "routes/app.edit-sets.tsx", { id: "routes/app.edit-sets" }),
    route("edits/new", "routes/app.edits.new.tsx", { id: "routes/app.edits.new" }),
    route("edits/:id", "routes/app.edits.$id.tsx", { id: "routes/app.edits.$id" }),
    route("import", "routes/app.import.tsx", { id: "routes/app.import" }),
    route("jobs", "routes/app.jobs._index.tsx", { id: "routes/app.jobs._index", index: true }),
    route("jobs/:id", "routes/app.jobs.$id.tsx", { id: "routes/app.jobs.$id" }, [
      route("download", "routes/app.jobs.$id.download.tsx", {
        id: "routes/app.jobs.$id.download",
      }),
    ]),
  ]),
] satisfies RouteConfig;
