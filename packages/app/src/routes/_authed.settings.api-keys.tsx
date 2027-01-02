import type { ApiKeyData } from "@/hooks/useApiKeys";

import { createFileRoute } from "@tanstack/react-router";
import { KeyIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { ApiKeyDialog } from "@/components/ApiKeyDialog";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { EmptyState } from "@/components/EmptyState";
import { InsetGroup } from "@/components/InsetGroup";
import { ListCard } from "@/components/ListCard";
import { Page } from "@/components/Page";
import { Section } from "@/components/Section";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useApiKeys, useRevokeApiKey } from "@/hooks/useApiKeys";
import { errorCodeOf } from "@/lib/api";
import { showErrorToast } from "@/lib/error-toast";
import { intlLocale } from "@/lib/locale";

const API_GUIDE =
	"https://github.com/leger-dosage/archant/blob/main/docs/deployment.md#using-the-api";

export const Route = createFileRoute("/_authed/settings/api-keys")({
	component: ApiKeysPage,
});

// Day and time: a last request minutes ago and one last month read differently.
const moment = new Intl.DateTimeFormat(intlLocale, { dateStyle: "long", timeStyle: "short" });

function ApiKeyRow({ apiKey, onRevoke }: { apiKey: ApiKeyData; onRevoke: () => void }) {
	const { t } = useTranslation();

	return (
		<div className="flex min-h-14 flex-wrap items-center gap-3 px-4 py-2 hover:bg-hover">
			<div className="flex min-w-0 flex-1 flex-col">
				<span className="truncate font-medium">{apiKey.name}</span>
				<span className="text-sm text-muted-foreground">
					{t(`apiKeys.scopes.${apiKey.scope}`)} ·{" "}
					{t("apiKeys.createdAt", { date: moment.format(apiKey.createdAt) })} ·{" "}
					{apiKey.lastUsedAt === null
						? t("apiKeys.neverUsed")
						: t("apiKeys.lastUsedAt", { date: moment.format(apiKey.lastUsedAt) })}
				</span>
			</div>
			<Button
				variant="outline"
				aria-label={t("apiKeys.revokeNamed", { name: apiKey.name })}
				onClick={onRevoke}
			>
				{t("apiKeys.revoke")}
			</Button>
		</div>
	);
}

/**
 * « Réglages › Clés API »: the signed-in administrator's own keys, each
 * revoked at once, and how a script sends one. Another administrator's keys
 * are not listed: a key acts as its owner.
 */
function ApiKeysPage() {
	const { t } = useTranslation();
	const apiKeys = useApiKeys();
	const revoke = useRevokeApiKey();
	const [creating, setCreating] = useState(false);
	// Kept while the dialog closes, so its text does not vanish mid-animation.
	const [target, setTarget] = useState<ApiKeyData | null>(null);
	const [open, setOpen] = useState(false);

	useEffect(() => {
		document.title = t("app.pageTitle", { page: t("apiKeys.title"), app: t("app.name") });
	}, [t]);

	const confirm = (apiKey: ApiKeyData) =>
		revoke.mutate(apiKey.id, {
			onSuccess: () => {
				toast.success(t("apiKeys.revoked", { name: apiKey.name }));
				setOpen(false);
			},
			onError: (error) => {
				const code = errorCodeOf(error);
				showErrorToast(code);

				// Already revoked: the dialog has nothing left to confirm.
				if (code === "NOT_FOUND") {
					setOpen(false);
				}
			},
		});

	const data = apiKeys.data;

	return (
		<Page
			centred
			title={t("apiKeys.title")}
			description={t("apiKeys.description")}
			actions={<Button onClick={() => setCreating(true)}>{t("apiKeys.create")}</Button>}
			className="gap-4"
		>
			{apiKeys.isPending && <Skeleton className="h-24 w-full" />}

			{apiKeys.isError && (
				<div role="alert" className="flex flex-col items-start gap-3 rounded-xl border bg-card p-4">
					<p className="text-muted-foreground">{t(`errors.${errorCodeOf(apiKeys.error)}`)}</p>
					<Button variant="outline" onClick={() => void apiKeys.refetch()}>
						{t("common.retry")}
					</Button>
				</div>
			)}

			{data !== undefined &&
				(data.length === 0 ? (
					// « Nouvelle clé API » is in the page's actions already.
					<EmptyState
						level={2}
						icon={{ kind: "transfer", icon: KeyIcon }}
						title={t("apiKeys.empty.title")}
						description={t("apiKeys.empty.description")}
						action={null}
					/>
				) : (
					<ListCard>
						<InsetGroup level={2} title={t("apiKeys.list")} count={data.length}>
							<ul aria-label={t("apiKeys.list")} className="divide-y divide-line">
								{data.map((apiKey) => (
									<li key={apiKey.id}>
										<ApiKeyRow
											apiKey={apiKey}
											onRevoke={() => {
												setTarget(apiKey);
												setOpen(true);
											}}
										/>
									</li>
								))}
							</ul>
						</InsetGroup>
					</ListCard>
				))}

			<Section title={t("apiKeys.usage.title")}>
				<div className="flex flex-col gap-3 p-4">
					<p className="text-sm text-muted-foreground">{t("apiKeys.usage.description")}</p>
					<code className="rounded bg-muted px-2 py-1 font-mono text-sm break-all">
						{`curl -H "X-Api-Key: …" ${window.location.origin}/api/v1/accounts`}
					</code>
					<p className="text-sm text-muted-foreground">{t("apiKeys.usage.lifetime")}</p>
					<a
						href={API_GUIDE}
						target="_blank"
						rel="noreferrer"
						className="self-start text-sm font-medium underline underline-offset-4"
					>
						{t("apiKeys.usage.guide")}
					</a>
				</div>
			</Section>

			<ApiKeyDialog open={creating} onOpenChange={setCreating} />

			{target !== null && (
				<ConfirmDialog
					open={open}
					onOpenChange={setOpen}
					title={t("apiKeys.revokeDialog.title", { name: target.name })}
					description={t("apiKeys.revokeDialog.description")}
					confirmLabel={t("apiKeys.revoke")}
					destructive
					pending={revoke.isPending}
					onConfirm={() => confirm(target)}
				/>
			)}
		</Page>
	);
}
