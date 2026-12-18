<script lang="ts">
	import { resolve } from '$app/paths';
	import { categoryLabel, formatDate, formatTime } from '#lib/format.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	type Row = PageProps['data']['free'][number];

	const g = $derived(data.game);
	const weekdays = ['neděle', 'pondělky', 'úterky', 'středy', 'čtvrtky', 'pátky', 'soboty'];
	const weekdayName = $derived(weekdays[new Date(`${g.date}T00:00:00Z`).getUTCDay()]);
	const teams = (x: { homeTeam: string | null; awayTeam: string | null }) =>
		`${x.homeTeam ?? '?'} – ${x.awayTeam ?? '?'}`;
	const hall = (h: { name: string | null; city: string | null }) =>
		[h.name, h.city].filter(Boolean).join(', ');
	const plural = (n: number, one: string, few: string, many: string) =>
		`${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;

	function stats(c: Row) {
		return [
			`${weekdayName} ${c.sameWeekday}×`,
			plural(c.games, 'zápas', 'zápasy', 'zápasů') + ' za rok',
			c.sameCompetition && g.competition ? `${g.competition} ${c.sameCompetition}×` : null,
			c.together ? `spolu ${c.together}×` : null,
			c.lastGame ? `naposledy ${formatDate(c.lastGame)}` : null
		]
			.filter(Boolean)
			.join(' · ');
	}

	const message = $derived(
		`Ahoj, nemohl bys za mě převzít zápas ${teams(g)}` +
			(g.competition ? ` (${g.competition})` : '') +
			` ${formatDate(g.date)}` +
			(g.startsAt ? ` v ${formatTime(g.startsAt)}` : '') +
			(hall(g.venue) ? `, ${hall(g.venue)}` : '') +
			`? Díky${data.myName ? `, ${data.myName}` : ''}`
	);
	let copied = $state(false);
	async function copyMessage() {
		await navigator.clipboard.writeText(message);
		copied = true;
		setTimeout(() => (copied = false), 1500);
	}

	const SHOWN = 20;
</script>

<svelte:head>
	<title>Hledání náhrady – Rozhodčí ČBF</title>
</svelte:head>

{#snippet person(c: Row)}
	{#if c.together > 0}
		<a
			class="font-medium hover:underline"
			href={resolve(`/games?kolega=${c.officialId}`)}
			title="Společné zápasy">{c.name}</a
		>
	{:else}
		<span class="font-medium">{c.name}</span>
	{/if}
	<span class="block text-xs text-muted">{stats(c)}</span>
{/snippet}

<div class="mx-auto max-w-3xl space-y-6">
	<div>
		<a href={resolve('/dashboard')} class="text-sm text-ink-2 hover:text-ink">← Přehled</a>
		<h1 class="mt-2 text-2xl font-semibold tracking-tight">Hledání náhrady</h1>
		<div class="mt-3 rounded-lg border border-line bg-surface p-4">
			<p class="font-medium">{teams(g)}</p>
			<p class="mt-0.5 text-sm text-ink-2">
				{formatDate(g.date)}{g.startsAt ? ` · ${formatTime(g.startsAt)}` : ' · čas neurčen'} ·
				{[g.competition, categoryLabel(g.competition, g.category)].filter(Boolean).join(' · ')}
			</p>
			<p class="text-sm text-ink-2">{hall(g.venue)} · já jako {g.roleName}</p>
			<div class="mt-3 flex flex-wrap items-center gap-2">
				<button
					type="button"
					class="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-ink hover:opacity-90"
					onclick={copyMessage}>{copied ? 'Zkopírováno' : 'Kopírovat zprávu pro kolegu'}</button
				>
				<span class="text-xs text-muted">Předání pak potvrdíte v ČABR.</span>
			</div>
		</div>
		<p class="mt-2 text-xs text-muted">
			Nabízím {g.role === 'commissioner' ? 'komisaře' : 'rozhodčí'} z oblasti zápasu, kteří za poslední
			rok odpískali aspoň 3 zápasy, nejdřív ty, kdo nejčastěji pískají v {weekdayName}. Zápas
			počítám na {g.minutes} min (v Praze 90, jinde 120), přejezd podle Mapy.com a příjezd {data.arrivalMinutes}
			min před zápasem. Delegace, které ČBF ještě nezveřejnilo, nevidím, takže se kolegy vždy zeptej.
		</p>
	</div>

	{#if data.alsoPlaying.length > 0}
		<section class="rounded-lg border border-danger/40 bg-surface">
			<h2 class="border-b border-danger/40 px-4 py-3 text-sm font-semibold text-danger">
				Ten den už pískají a stihnou to
			</h2>
			<ul class="divide-y divide-line">
				{#each data.alsoPlaying as c (c.officialId)}
					<li class="border-l-4 border-danger px-4 py-2.5 text-sm">
						{@render person(c)}
						{#each c.fits as f (f.game.gameId)}
							<span class="mt-1 block text-xs text-danger">
								{f.before ? 'Před tím' : 'Potom'}: {formatTime(f.game.startsAt)}
								{teams(f.game)}{hall(f.game.venue) ? `, ${hall(f.game.venue)}` : ''}
								· {f.before ? `končí ${formatTime(f.endsAt)}, ` : ''}přejezd {f.travelEstimated
									? '≈ '
									: ''}{f.travelMinutes} min · rezerva {f.reserveMinutes} min
							</span>
						{/each}
					</li>
				{/each}
			</ul>
		</section>
	{/if}

	{#if data.unknownTime.length > 0}
		<section class="rounded-lg border border-line bg-surface">
			<h2 class="border-b border-line px-4 py-3 text-sm font-semibold">
				Ten den pískají, čas nevím
			</h2>
			<ul class="divide-y divide-line">
				{#each data.unknownTime as c (c.officialId)}
					<li class="px-4 py-2.5 text-sm">
						{@render person(c)}
						<span class="mt-1 block text-xs text-ink-2">
							Má zápas, u kterého ČBF neuvádí čas, nebo zápas sám čas nemá. Ověř to.
						</span>
					</li>
				{/each}
			</ul>
		</section>
	{/if}

	<section class="rounded-lg border border-line bg-surface">
		<h2 class="border-b border-line px-4 py-3 text-sm font-semibold">
			Volní kolegové <span class="font-normal text-muted">({data.free.length})</span>
		</h2>
		{#if data.free.length === 0}
			<p class="px-4 py-6 text-sm text-muted">Nikoho volného jsem nenašel.</p>
		{:else}
			<ul class="divide-y divide-line">
				{#each data.free.slice(0, SHOWN) as c (c.officialId)}
					<li class="px-4 py-2.5 text-sm">{@render person(c)}</li>
				{/each}
			</ul>
			{#if data.free.length > SHOWN}
				<details class="border-t border-line">
					<summary class="cursor-pointer px-4 py-2 text-sm text-accent">
						Zobrazit všechny ({data.free.length})
					</summary>
					<ul class="divide-y divide-line">
						{#each data.free.slice(SHOWN) as c (c.officialId)}
							<li class="px-4 py-2.5 text-sm">{@render person(c)}</li>
						{/each}
					</ul>
				</details>
			{/if}
		{/if}
	</section>

	{#if data.clashing > 0}
		<p class="text-xs text-muted">
			Kvůli zápasu, který se ten den kryje, jsem vynechal {plural(
				data.clashing,
				'kolegu',
				'kolegy',
				'kolegů'
			)}.
		</p>
	{/if}
</div>
