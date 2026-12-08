<script lang="ts">
	// A round color swatch that opens the system color picker. The native
	// `<input type="color">` sits invisibly over the swatch, so the click is the
	// picker's own and works on desktop and mobile alike.
	//
	// `value` is the color the entity has of its own ("" when it has none);
	// `fallback` is what it shows meanwhile (a project shows its domain's). A
	// swatch without its own color is drawn as a ring, filled once it has one.
	// The pick is written on `change` (when the picker closes), not on every
	// drag, so one pick is one write.

	interface Props {
		value: string;
		fallback?: string;
		label: string;
		/** "s" (the default) for list rows, "m" for the detail pane. */
		size?: "s" | "m";
		disabled?: boolean;
		onPick: (color: string) => void;
	}

	let { value, fallback, label, size = "s", disabled = false, onPick }: Props = $props();

	const shown = $derived(value || fallback || "");
	// The native picker only takes #rrggbb; anything else opens on grey.
	const pickerValue = $derived(/^#[0-9a-f]{6}$/i.test(shown) ? shown : "#888888");
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<label
	class="kairos-swatch"
	class:size-m={size === "m"}
	class:own={value !== ""}
	class:disabled
	style:--swatch={shown || undefined}
	aria-label={label}
	onclick={(e) => e.stopPropagation()}
>
	<input
		type="color"
		value={pickerValue}
		{disabled}
		aria-label={label}
		onchange={(e) => onPick(e.currentTarget.value)}
	/>
</label>

<style>
	.kairos-swatch {
		position: relative;
		flex: none;
		width: var(--icon-s);
		height: var(--icon-s);
		margin: 0 var(--size-2-1);
		border-radius: 50%;
		box-shadow: inset 0 0 0 2px var(--swatch, var(--text-faint));
		cursor: pointer;
	}
	.kairos-swatch.own {
		background: var(--swatch);
		box-shadow: inset 0 0 0 1px var(--background-modifier-border);
	}
	.kairos-swatch.size-m {
		width: var(--icon-l);
		height: var(--icon-l);
	}
	.kairos-swatch.disabled {
		cursor: default;
		opacity: 0.5;
	}
	.kairos-swatch:not(.disabled):hover {
		outline: 2px solid var(--background-modifier-border-hover);
		outline-offset: 1px;
	}
	input {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		margin: 0;
		padding: 0;
		border: none;
		opacity: 0;
		cursor: inherit;
	}
</style>
