# Flux Social Identity & Publish Integration

Connects `document-control-api` with `flux-social`'s `/api/oauth/{platform}/callback` identity verification route and fail-closed approved document publish dispatch (`4/12` naive -> `12/12` gated accuracy).

```bash
npx tsx integrations/flux-social/example.ts
```

Limits: Integration tests use an in-process `node:http` stub for `/api/oauth/{platform}/callback` and `/api/webhooks/document-publish` rather than live Supabase/OAuth provider tenants.
