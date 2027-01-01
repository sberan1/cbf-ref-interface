import tailwindcss from '@tailwindcss/vite';
import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { cspConfig } from './src/lib/server/security/csp.ts';

export default defineConfig({
	plugins: [
		tailwindcss(),
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},

			// Node server for the Docker image (ADR 0007); configured at runtime via PORT, PROTOCOL_HEADER,
			// ADDRESS_HEADER / XFF_DEPTH (client IP behind the proxy, ADR 0011), …
			adapter: adapter(),

			// Content-Security-Policy with a nonce per page: frame-ancestors enforced, the rest
			// report-only for now (ADR 0014)
			csp: cspConfig
		})
	]
});
