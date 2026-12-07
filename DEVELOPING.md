# Developing

Apple Watch remote for the RemNote flashcard queue on Mac and iPad.

    Watch app --HTTPS--> relay (Cloudflare Worker) <--WebSocket-- RemNote plugin

- `shared/protocol.ts`  messages used by both sides
- `relay/`              pairing, routing and the stand-in web remote (`/remote`)
- `src/`, `public/`     RemNote plugin (repo root, as RemNote expects); `src/controller.ts` holds the safety rules
- `scripts/e2e.ts`      real relay + plugin code against a fake queue

    npm install
    npm test            # unit tests
    npm run check       # type checks
    npm run relay:dev   # relay on http://localhost:8787
    npm run dev         # plugin on http://localhost:8091
    npm run e2e         # needs relay:dev running

Test changes with a throwaway RemNote deck, not real study cards.

## Deploying your own relay

    npx wrangler login
    npm run deploy      # tests, builds the plugin, deploys relay + plugin files

Then put the relay address in the plugin settings and in `watch/Local.xcconfig` (see `watch/Config.xcconfig`).

See `README.md` for what the plugin sends and why.
