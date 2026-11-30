import type { ApiTokenData } from "@/hooks/useApiTokens";

import { createFileRoute } from "@tanstack/react-router";
import { KeyRoundIcon } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { ConfirmDialog } from "@/components/ConfirmDialog";
import { CopyableAddress } from "@/components/CopyableAddress";
import { EmptyState } from "@/components/EmptyState";
import { ListCard } from "@/components/ListCard";
import { Page } from "@/components/Page";
import { Section } from "@/components/Section";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useApiTokens, useCreateApiToken, useRevokeApiToken } from "@/hooks/useApiTokens";
import { errorCodeOf } from "@/lib/api";
import { showErrorToast } from "@/lib/error-toast";
import { intlLocale } from "@/lib/locale";

export const Route = createFileRoute("/_authed/settings/api-access")({
	component: ApiAccessPage,
});

const dateTime = new Intl.DateTimeFormat(intlLocale, { dateStyle: "long", timeStyle: "short" });
const API_TOKEN_GUIDE =
	"https://github.com/leger-dosage/archant/blob/main/docs/deployment.md#api-access-tokens";

function ApiTokenRow({ token, onRevoke }: { token: ApiTokenData; onRevoke: () => void }) {
	const { t } = useTranslation();

	return (
		<div className="flex min-h-16 flex-wrap items-center gap-3 px-4 py-3 hover:bg-hover">
			<div className="flex min-w-0 flex-1 flex-col gap-1">
				<span className="truncate font-medium">{token.name}</span>
				<span className="text-sm text-muted-foreground">
					{t("settings.apiTokens.createdAt", { date: dateTime.format(token.createdAt) })} ·{" "}
					{token.lastUsedAt === null
						? t("settings.apiTokens.neverUsed")
						: t("settings.apiTokens.lastUsedAt", { date: dateTime.format(token.lastUsedAt) })}
				</span>
			</div>
			<Button
				variant="outline"
				aria-label={t("settings.apiTokens.revokeNamed", { name: token.name })}
				onClick={onRevoke}
			>
				{t("settings.apiTokens.revoke")}
			</Button>
		</div>
	);
}

function ApiAccessPage() {
	const { t } = useTranslation();
	const tokens = useApiTokens();
	const create = useCreateApiToken();
	const revoke = useRevokeApiToken();
	const [name, setName] = useState("");
	const [createdToken, setCreatedToken] = useState<{
		secret: string;
		name: string;
	} | null>(null);
	const [target, setTarget] = useState<ApiTokenData | null>(null);

	useEffect(() => {
		document.title = t("app.pageTitle", {
			page: t("settings.apiTokens.title"),
			app: t("app.name"),
		});
	}, [t]);

	const createToken = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		create.mutate(name.trim(), {
			onSuccess: (token) => {
				setName("");
				setCreatedToken({ secret: token.secret, name: token.name });
				toast.success(t("settings.apiTokens.created"));
			},
			onError: (error) => showErrorToast(errorCodeOf(error)),
		});
	};

	const dismissSecret = () => {
		setCreatedToken(null);
		create.reset();
	};

	const revokeToken = () => {
		if (target === null) {
			return;
		}

		revoke.mutate(target.id, {
			onSuccess: () => {
				toast.success(t("settings.apiTokens.revoked", { name: target.name }));
				setTarget(null);
			},
			onError: (error) => {
				const code = errorCodeOf(error);
				showErrorToast(code);
				if (code === "NOT_FOUND") {
					setTarget(null);
					void tokens.refetch();
				}
			},
		});
	};

	return (
		<Page
			centred
			title={t("settings.apiTokens.title")}
			description={t("settings.apiTokens.description")}
			className="gap-4"
		>
			<Section title={t("settings.apiTokens.create")}>
				<form onSubmit={createToken} className="flex flex-col gap-4 p-4">
					<p className="text-sm font-medium">{t("settings.apiTokens.authority")}</p>
					<div className="flex flex-col gap-2">
						<Label htmlFor="api-token-name">{t("settings.apiTokens.name")}</Label>
						<Input
							id="api-token-name"
							maxLength={80}
							required
							value={name}
							placeholder={t("settings.apiTokens.namePlaceholder")}
							onChange={(event) => setName(event.currentTarget.value)}
						/>
					</div>
					<div>
						<Button type="submit" disabled={create.isPending || name.trim().length === 0}>
							{t("settings.apiTokens.create")}
						</Button>
					</div>
				</form>
			</Section>
			<a
				href={API_TOKEN_GUIDE}
				target="_blank"
				rel="noreferrer"
				className="self-start text-sm font-medium underline underline-offset-4"
			>
				{t("settings.apiTokens.guide")}
			</a>

			<Section title={t("settings.apiTokens.list")}>
				{tokens.isPending && (
					<div role="status" className="p-4 text-sm text-muted-foreground">
						{t("common.loading")}
					</div>
				)}
				{tokens.isError && (
					<div role="alert" className="flex flex-col items-start gap-3 p-4">
						<p className="text-sm text-muted-foreground">
							{t(`errors.${errorCodeOf(tokens.error)}`)}
						</p>
						<Button variant="outline" onClick={() => void tokens.refetch()}>
							{t("common.retry")}
						</Button>
					</div>
				)}
				{tokens.data !== undefined && tokens.data.length === 0 && (
					<EmptyState
						level={2}
						icon={{ kind: "transfer", icon: KeyRoundIcon }}
						title={t("settings.apiTokens.empty.title")}
						description={t("settings.apiTokens.empty.description")}
						action={null}
					/>
				)}
				{tokens.data !== undefined && tokens.data.length > 0 && (
					<ListCard>
						<ul aria-label={t("settings.apiTokens.list")} className="divide-y divide-line">
							{tokens.data.map((token) => (
								<li key={token.id}>
									<ApiTokenRow token={token} onRevoke={() => setTarget(token)} />
								</li>
							))}
						</ul>
					</ListCard>
				)}
			</Section>

			<Dialog
				open={createdToken !== null}
				onOpenChange={(open) => {
					if (!open) {
						dismissSecret();
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t("settings.apiTokens.secretDialog.title")}</DialogTitle>
						<DialogDescription>
							{t("settings.apiTokens.secretDialog.description")}
						</DialogDescription>
					</DialogHeader>
					{createdToken !== null && (
						<CopyableAddress
							value={createdToken.secret}
							copyLabel={t("settings.apiTokens.secretDialog.copy")}
						/>
					)}
					<DialogFooter>
						<Button onClick={dismissSecret}>{t("settings.apiTokens.secretDialog.close")}</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<ConfirmDialog
				open={target !== null}
				onOpenChange={(open) => {
					if (!open) {
						setTarget(null);
					}
				}}
				title={t("settings.apiTokens.revokeDialog.title", { name: target?.name ?? "" })}
				description={t("settings.apiTokens.revokeDialog.description")}
				confirmLabel={t("settings.apiTokens.revoke")}
				destructive
				pending={revoke.isPending}
				onConfirm={revokeToken}
			/>
		</Page>
	);
}
