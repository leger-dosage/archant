import type { CreatedApiKeyData } from "@/hooks/useApiKeys";

import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useState } from "react";
import { useController, useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";

import type { CreateApiKeyInput } from "@archant/api/schemas/api-keys";
import { createApiKeySchema } from "@archant/api/schemas/api-keys";
import { API_KEY_SCOPES } from "@archant/data/api-key-scopes";

import { ChoiceField } from "@/components/ChoiceField";
import { CopyableAddress } from "@/components/CopyableAddress";
import { FieldMessage } from "@/components/FieldMessage";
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
import { useCreateApiKey } from "@/hooks/useApiKeys";
import { ApiError } from "@/lib/api";
import { showErrorToast } from "@/lib/error-toast";
import { applyFieldErrors } from "@/lib/form-errors";

const FIELD_NAMES = ["name", "scope"] as const;

// The narrower access: a script that only reads must not be able to write by default.
const EMPTY: CreateApiKeyInput = { name: "", scope: "read" };

/** Creates a key, then shows it once: only its hash is stored, so nothing can show it again. */
export function ApiKeyDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const createApiKey = useCreateApiKey();
	const form = useForm<CreateApiKeyInput>({
		resolver: zodResolver(createApiKeySchema),
		defaultValues: EMPTY,
	});
	const scope = useController({ control: form.control, name: "scope" });
	const { errors, isSubmitting } = form.formState;
	const [created, setCreated] = useState<CreatedApiKeyData | null>(null);

	// A fresh form each time it opens; the last key is gone for good.
	useEffect(() => {
		if (open) {
			form.reset(EMPTY);
			setCreated(null);
		}
	}, [open, form]);

	const submit = form.handleSubmit(async (values) => {
		try {
			setCreated(await createApiKey.mutateAsync(values));
		} catch (caught) {
			const apiError = caught instanceof ApiError ? caught : new ApiError("INTERNAL_ERROR");
			const unplaced = applyFieldErrors(apiError.fields, FIELD_NAMES, form.setError);

			if (
				apiError.code !== "VALIDATION_ERROR" ||
				unplaced.length > 0 ||
				apiError.fields.length === 0
			) {
				showErrorToast(apiError.code);
			}
		}
	});

	return (
		// Closed while the server answers, it would create a key nobody sees.
		<Dialog open={open} onOpenChange={(next) => !isSubmitting && onOpenChange(next)}>
			<DialogContent
				showCloseButton={false}
				// Once the key shows, only « Terminé » closes: a stray Escape or
				// click would lose a key nothing can show again.
				{...(created === null
					? {}
					: {
							onEscapeKeyDown: (event: KeyboardEvent) => event.preventDefault(),
							onInteractOutside: (event: Event) => event.preventDefault(),
						})}
			>
				{created === null ? (
					<>
						<DialogHeader>
							<DialogTitle>{t("apiKeys.createDialog.title")}</DialogTitle>
							<DialogDescription>{t("apiKeys.createDialog.description")}</DialogDescription>
						</DialogHeader>
						<form
							id="api-key-form"
							noValidate
							className="flex flex-col gap-4"
							onSubmit={(event) => void submit(event)}
						>
							<div className="flex flex-col gap-1.5">
								<Label htmlFor="api-key-name">{t("apiKeys.createDialog.name")}</Label>
								<Input
									id="api-key-name"
									autoComplete="off"
									placeholder={t("apiKeys.createDialog.namePlaceholder")}
									aria-invalid={errors.name !== undefined}
									{...(errors.name === undefined
										? {}
										: { "aria-describedby": "api-key-name-error" })}
									{...form.register("name")}
								/>
								<FieldMessage
									id="api-key-name-error"
									error={errors.name}
									messages={{ name_taken: t("apiKeys.createDialog.nameTaken") }}
								/>
							</div>
							<div className="flex flex-col gap-1.5">
								<ChoiceField
									id="api-key-scope"
									label={t("apiKeys.createDialog.scope")}
									value={scope.field.value}
									options={API_KEY_SCOPES.map((value) => ({
										value,
										label: t(`apiKeys.scopes.${value}`),
									}))}
									onChange={scope.field.onChange}
								/>
								<p className="text-xs text-muted-foreground">
									{t(`apiKeys.scopeHelp.${scope.field.value}`)}
								</p>
								<FieldMessage id="api-key-scope-error" error={errors.scope} />
							</div>
						</form>
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								disabled={isSubmitting}
								onClick={() => onOpenChange(false)}
							>
								{t("common.cancel")}
							</Button>
							<Button type="submit" form="api-key-form" disabled={isSubmitting}>
								{t("apiKeys.createDialog.submit")}
							</Button>
						</DialogFooter>
					</>
				) : (
					<>
						<DialogHeader>
							<DialogTitle>
								{t("apiKeys.createDialog.keyTitle", { name: created.name })}
							</DialogTitle>
							<DialogDescription>{t("apiKeys.createDialog.keyOnce")}</DialogDescription>
						</DialogHeader>
						<CopyableAddress value={created.key} copyLabel={t("apiKeys.createDialog.copy")} />
						<DialogFooter>
							<Button type="button" onClick={() => onOpenChange(false)}>
								{t("apiKeys.createDialog.done")}
							</Button>
						</DialogFooter>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
