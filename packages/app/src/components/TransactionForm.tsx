import type { TransferLink } from "@/components/TransactionLinks";
import type { TransactionType } from "@/components/TransactionTypeTabs";
import type { AccountSummaryData } from "@/hooks/useAccounts";
import type { TransactionData } from "@/hooks/useTransactions";
import type { Nature } from "@/lib/amount-sign";
import type { FormEvent } from "react";
import type { FieldError } from "react-hook-form";

import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useMemo, useRef, useState } from "react";
import { useController, useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";

import type { TransactionFormInput } from "@archant/api/schemas/transactions";
import { transactionFormSchema } from "@archant/api/schemas/transactions";
import type { AccountType } from "@archant/data/account-types";
import { supportsTrades } from "@archant/data/account-types";
import type { CurrencyCode } from "@archant/data/money";
import { categorySetOnOutflow, countedTransfer } from "@archant/data/transfer-kinds";

import { ActivityLabelField } from "@/components/ActivityLabelField";
import { AmountField } from "@/components/AmountField";
import { BlurNoteField } from "@/components/BlurNoteField";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { ConvertBlock } from "@/components/ConvertTradeDialog";
import { DateField } from "@/components/DateField";
import { FieldMessage } from "@/components/FieldMessage";
import { TransactionAttachments } from "@/components/TransactionAttachments";
import { CategoryField, MerchantField, TagsField } from "@/components/TransactionFields";
import {
	DuplicateBlock,
	PendingMergeBlock,
	PostedMatchBlock,
	RecurringBlock,
	TransferBlock,
} from "@/components/TransactionLinks";
import { ProtectionBlock } from "@/components/TransactionProtection";
import { SplitBlock } from "@/components/TransactionSplit";
import { TransactionTypeTabs } from "@/components/TransactionTypeTabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { SheetFooter } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { useAttachmentCount } from "@/hooks/useAttachments";
import { useOfferRule } from "@/hooks/useOfferRule";
import { useCanWrite } from "@/hooks/usePermissions";
import {
	useCreateTransaction,
	useDeleteTransaction,
	useSplit,
	useUpdateTransaction,
} from "@/hooks/useTransactions";
import { joinAmount, splitAmount } from "@/lib/amount-sign";
import { ApiError } from "@/lib/api";
import { showErrorToast } from "@/lib/error-toast";
import { applyFieldErrors } from "@/lib/form-errors";
import { formatMoney } from "@/lib/format-money";
import { protectedFromSync } from "@/lib/locked-fields";
import { valuesOf } from "@/lib/transaction-form";
import { showsCategory } from "@/lib/transfers";

const FIELD_NAMES = [
	"date",
	"label",
	"amount",
	"notes",
	"categoryId",
	"merchantId",
	"tagIds",
] as const;

type FieldName = (typeof FIELD_NAMES)[number];

export type SheetAccount = {
	permission?: AccountSummaryData["permission"];
	id: string;
	currency: CurrencyCode;
	/** An investment account's or a crypto exchange's lines can be converted into trades. */
	type: AccountType;
	subtype: string | null;
};

/**
 * A new transaction from `/transactions`, whose account is picked in the
 * form, as Sure's `account_id` select: the accounts offered, sorted, and the
 * one it starts on, null for none.
 */
export type AccountChoice = {
	accounts: readonly (SheetAccount & { name: string })[];
	initialAccountId: string | null;
	/** What the amount parses in until an account is picked. */
	fallbackCurrency: CurrencyCode;
};

function isAccountChoice(account: SheetAccount | AccountChoice): account is AccountChoice {
	return "accounts" in account;
}

/** The account a save goes to, null until one is picked, and the currency the amount parses in. */
function accountOf(
	account: SheetAccount | AccountChoice,
	chosenId: string | null,
): { chosen: SheetAccount | null; currency: CurrencyCode } {
	if (!isAccountChoice(account)) {
		return { chosen: account, currency: account.currency };
	}

	const chosen = account.accounts.find((option) => option.id === chosenId) ?? null;

	return { chosen, currency: chosen?.currency ?? account.fallbackCurrency };
}

function sameTags(a: readonly string[], b: readonly string[]): boolean {
	const set = new Set(a);

	return set.size === b.length && b.every((id) => set.has(id));
}

type TransactionFormProps = {
	/** The fixed account, or, for a new transaction only, the accounts to pick from. */
	account: SheetAccount | AccountChoice;
	transaction: TransactionData | null;
	/** After a save or a delete. */
	onClose: () => void;
	/**
	 * After a merge, a split, its edit or its undoing: the sheet closes and
	 * focus goes to that row, the survivor's or the split parent's.
	 */
	onCloseFocusing: (rowId: string) => void;
	/** Annuler: the sheet decides whether to ask first. */
	onCancel: () => void;
	onDirtyChange: (dirty: boolean) => void;
	/** A new transaction only: the type tabs, whose « Virement » swaps in the transfer form. */
	onTypeChange?: ((type: TransactionType) => void) | undefined;
	/** The tab a new transaction starts on, back from « Virement ». */
	initialNature?: Nature | undefined;
};

export function TransactionForm({
	account,
	transaction,
	onClose,
	onCloseFocusing,
	onCancel,
	onDirtyChange,
	onTypeChange,
	initialNature,
}: TransactionFormProps) {
	const { t } = useTranslation();
	// A guest reads every field, disabled, and saves nothing.
	const canWriteHousehold = useCanWrite();
	const choice = isAccountChoice(account) ? account : null;
	const [chosenId, setChosenId] = useState(choice?.initialAccountId ?? null);
	const [accountMissing, setAccountMissing] = useState(false);
	const [noteDirty, setNoteDirty] = useState(false);
	const { chosen, currency } = accountOf(account, chosenId);
	const permission = chosen?.permission;
	const canWrite =
		canWriteHousehold &&
		(transaction === null || permission === "owner" || permission === "full_control");
	const canAnnotate = canWrite || (canWriteHousehold && permission === "read_write");
	const accountId = chosen?.id ?? "";
	const createTransaction = useCreateTransaction(accountId);
	const updateTransaction = useUpdateTransaction(accountId);
	const offerRule = useOfferRule();
	const deleteTransaction = useDeleteTransaction(accountId);
	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const [transfer, setTransfer] = useState<TransferLink>(transaction?.transfer ?? null);
	// Hidden once resolved here; a refetch clearing the flag hides it too.
	const [duplicateHidden, setDuplicateHidden] = useState(false);
	const duplicate = transaction?.possibleDuplicate === true && !duplicateHidden;
	// The pending blocks go once booked or dismissed here; a refetch hides them too.
	const [pendingResolved, setPendingResolved] = useState(false);
	const [postedMatchHidden, setPostedMatchHidden] = useState(false);
	const pendingLine = transaction?.pending === true && !pendingResolved;
	// Hidden once unlocked here, as the duplicate block once resolved.
	const [unlocked, setUnlocked] = useState(false);
	const locked = transaction !== null && protectedFromSync(transaction) && !unlocked;
	// A split's parent and its lines keep their date, amount and exclusion,
	// which only the split changes (AD-20); a line keeps the label and the
	// category the split gave it and its parent's merchant, as Sure's drawer
	// disables them, and goes only with its parent.
	const splitParent = transaction?.splitParent === true;
	const splitChild = transaction !== null && transaction.parentEntryId !== null;
	const inSplit = splitParent || splitChild;
	// The ledger's own refusal, read from what the sheet shows: a transfer
	// matched here meanwhile counts.
	const splittable =
		transaction !== null &&
		!inSplit &&
		transfer === null &&
		!transaction.pending &&
		!transaction.excluded &&
		!duplicate;
	// What the delete takes with it: its own attachments and, for a split's
	// parent, its lines'. The lines' lists are read only once it is asked for.
	const split = useSplit(transaction?.id ?? "", splitParent);
	const goingIds =
		transaction === null
			? []
			: [transaction.id, ...(split.data?.children.map((line) => line.id) ?? [])];
	const { count: goingAttachmentCount, loading: countingAttachments } = useAttachmentCount(
		goingIds,
		confirmingDelete,
	);
	// Confirmed only once the count is known, so the dialog never omits a
	// receipt that goes; a failed read releases it.
	const attachmentCountUnknown = countingAttachments || (splitParent && split.isPending);
	const formRef = useRef<HTMLFormElement>(null);
	// Rebuilt when another account is picked: the typed amount stays, and parses
	// in that account's currency.
	const schema = useMemo(() => transactionFormSchema(currency), [currency]);
	const form = useForm<TransactionFormInput>({
		// `raw` hands the typed text to the API as is: the same schema parses it
		// there, into minor units of the account's currency.
		resolver: zodResolver(schema, undefined, { raw: true }),
		defaultValues: {
			...valuesOf(transaction),
			...(canAnnotate && transaction !== null ? { notes: "" } : {}),
		},
	});
	const { errors, isSubmitting, isDirty, dirtyFields } = form.formState;
	const startingTags = useRef(transaction?.tagIds ?? []);
	const date = useController({ control: form.control, name: "date" });
	const amount = useController({ control: form.control, name: "amount" });
	const excluded = useController({ control: form.control, name: "excluded" });
	const oneTime = useController({ control: form.control, name: "oneTime" });
	const category = useController({ control: form.control, name: "categoryId" });
	const merchant = useController({ control: form.control, name: "merchantId" });
	const tagIds = useController({ control: form.control, name: "tagIds" });
	// The tabs' sign, for a new transaction; an edit keeps the toggle beside the amount.
	const [nature, setNature] = useState<Nature>(initialNature ?? "expense");
	const tabs = transaction === null && onTypeChange !== undefined;

	const dirty = isDirty || noteDirty;
	const accountChanged = choice !== null && chosenId !== choice.initialAccountId;

	useEffect(() => {
		onDirtyChange(dirty || accountChanged);
	}, [dirty, accountChanged, onDirtyChange]);

	const showError = (error: unknown) => {
		const apiError = error instanceof ApiError ? error : new ApiError("INTERNAL_ERROR");
		const unplaced = applyFieldErrors(apiError.fields, FIELD_NAMES, form.setError);

		if (
			apiError.code !== "VALIDATION_ERROR" ||
			unplaced.length > 0 ||
			apiError.fields.length === 0
		) {
			showErrorToast(apiError.code);
		}
	};

	const submit = form.handleSubmit(async (values) => {
		// Said under « Compte » by `save`; nothing is sent.
		if (chosen === null) {
			return;
		}

		try {
			if (transaction === null) {
				// A new transaction is always counted, starts « Sans catégorie » and
				// « Sans marchand », and carries no tag: the switch, the category, the
				// merchant and the tags show on edits only.
				const {
					excluded: _excluded,
					oneTime: _oneTime,
					categoryId: _categoryId,
					merchantId: _merchantId,
					tagIds: _tagIds,
					...input
				} = values;
				await createTransaction.mutateAsync(input);
			} else {
				// Sent only when changed: a category, a merchant or a tag deleted
				// elsewhere since the sheet opened would otherwise refuse the save of
				// any other field. Tags are a set, so their order is no change.
				const {
					categoryId,
					merchantId,
					oneTime: oneTimeValue,
					tagIds: tags,
					date: savedDate,
					amount: savedAmount,
					label,
					excluded: excludedValue,
				} = values;
				const input = {
					...(canWrite && dirtyFields.date === true ? { date: savedDate } : {}),
					...(canWrite && dirtyFields.amount === true ? { amount: savedAmount } : {}),
					...(canWrite && dirtyFields.label === true ? { label } : {}),
					...(canWrite && dirtyFields.excluded === true ? { excluded: excludedValue } : {}),
					// Hidden once a transfer the dashboard does not count is matched in
					// this sheet: not the user's to save.
					...(dirtyFields.categoryId === true && showsCategory(transaction.amount, transfer)
						? { categoryId }
						: {}),
					...(dirtyFields.merchantId === true ? { merchantId } : {}),
					// Pairing a transfer in this sheet clears it: an untouched switch never sets it back.
					...(canWrite && dirtyFields.oneTime === true ? { oneTime: oneTimeValue } : {}),
					...(sameTags(tags, startingTags.current)
						? {}
						: { tagIds: tags, previousTagIds: startingTags.current }),
				};
				const saved = await updateTransaction.mutateAsync({ id: transaction.id, input });

				if (input.categoryId !== undefined && input.categoryId !== null) {
					void offerRule({ id: saved.id, label: saved.label, categoryId: input.categoryId });
				}
			}
			// No success toast: the row and the balance changing say it.
			onClose();
		} catch (error) {
			showError(error);
		}
	});

	const save = (event: FormEvent<HTMLFormElement>) => {
		if (chosen === null) {
			setAccountMissing(true);
		}

		void submit(event);
	};

	const remove = async () => {
		if (transaction === null) {
			return;
		}

		try {
			await deleteTransaction.mutateAsync(transaction.id);
			setConfirmingDelete(false);
			onClose();
		} catch (error) {
			setConfirmingDelete(false);
			showError(error);
		}
	};

	// An array field's error may carry one per item; the API reports the set as a whole.
	const tagsError: FieldError | undefined =
		errors.tagIds?.type === undefined
			? undefined
			: {
					type: errors.tagIds.type,
					...(errors.tagIds.message === undefined ? {} : { message: errors.tagIds.message }),
				};

	const describedBy = (name: FieldName) =>
		errors[name] === undefined ? {} : { "aria-describedby": `transaction-${name}-error` };

	return (
		<>
			<form
				ref={formRef}
				id="transaction-form"
				noValidate
				className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4"
				onSubmit={(event) => {
					// A dialog opened from a block below is portaled out of this form,
					// but React bubbles its submit here along the component tree: the
					// split dialog's « Diviser » once also saved this sheet.
					if (event.target !== event.currentTarget) {
						return;
					}

					if (!canAnnotate) {
						event.preventDefault();
						return;
					}

					save(event);
				}}
			>
				{tabs && (
					<TransactionTypeTabs
						value={nature}
						onChange={(type) => {
							if (type === "transfer") {
								onTypeChange?.(type);
								return;
							}

							setNature(type);
							amount.field.onChange(
								joinAmount({
									nature: type,
									magnitude: splitAmount(amount.field.value, nature).magnitude,
								}),
							);
						}}
					/>
				)}
				{transaction !== null &&
					pendingLine &&
					transaction.postedMatch !== null &&
					!postedMatchHidden && (
						<PostedMatchBlock
							transaction={transaction}
							onDismissed={() => {
								setPostedMatchHidden(true);
								// The block goes with the button that had focus: the next control takes it.
								requestAnimationFrame(() =>
									formRef.current?.querySelector<HTMLElement>("button, input, textarea")?.focus(),
								);
							}}
							onMerged={onCloseFocusing}
							onResolved={() => setPendingResolved(true)}
							onGone={onClose}
						/>
					)}
				{transaction !== null && locked && (
					<ProtectionBlock
						transaction={transaction}
						onUnlocked={() => {
							setUnlocked(true);
							// The block goes with the button that had focus: the next control takes it.
							requestAnimationFrame(() =>
								formRef.current?.querySelector<HTMLElement>("button, input, textarea")?.focus(),
							);
						}}
					/>
				)}
				{transaction !== null && (
					<SplitBlock
						transaction={transaction}
						currency={currency}
						splittable={splittable}
						dirty={dirty}
						onDone={onCloseFocusing}
					/>
				)}
				{/* The ledger's conversion refuses what it refuses a split (AD-20). */}
				{transaction !== null &&
					canWrite &&
					chosen !== null &&
					supportsTrades(chosen) &&
					splittable && (
						<ConvertBlock
							transaction={transaction}
							currency={currency}
							dirty={dirty}
							onConverted={onClose}
						/>
					)}
				{transaction !== null && duplicate && (
					<DuplicateBlock
						transaction={transaction}
						onDismissed={() => {
							setDuplicateHidden(true);
							// The block goes with the button that had focus: the next control takes it.
							requestAnimationFrame(() =>
								formRef.current?.querySelector<HTMLElement>("button, input, textarea")?.focus(),
							);
						}}
						onMerged={onCloseFocusing}
						onResolved={() => setDuplicateHidden(true)}
						onGone={onClose}
					/>
				)}
				{transaction !== null && canWrite && pendingLine && !inSplit && (
					<PendingMergeBlock
						transaction={transaction}
						onMerged={onCloseFocusing}
						onResolved={() => setPendingResolved(true)}
						onGone={onClose}
					/>
				)}
				{/* A line offers no picker, as Sure's `unless @entry.split_child?`; one the
				    matcher paired shows its transfer, to confirm or refuse it here. */}
				{transaction !== null && !splitParent && (!splitChild || transfer !== null) && (
					<TransferBlock transaction={transaction} transfer={transfer} onChange={setTransfer} />
				)}
				{/* A transfer side follows a series only through « Marquer comme récurrent », as Sure's;
				    a proposal's is a standard row. */}
				{transaction !== null && !splitParent && countedTransfer(transfer) === null && (
					<RecurringBlock transaction={transaction} dirty={dirty} />
				)}

				<fieldset disabled={!canAnnotate} className="flex min-w-0 flex-col gap-4">
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="transaction-date">{t("transactions.form.date")}</Label>
						<DateField
							id="transaction-date"
							value={date.field.value}
							onChange={date.field.onChange}
							onBlur={date.field.onBlur}
							disabled={!canWrite || inSplit}
							invalid={errors.date !== undefined}
							{...(errors.date === undefined ? {} : { describedBy: "transaction-date-error" })}
						/>
						<FieldMessage id="transaction-date-error" error={errors.date} />
					</div>

					<div className="flex flex-col gap-1.5">
						<Label htmlFor="transaction-label">{t("transactions.form.label")}</Label>
						<Input
							id="transaction-label"
							autoComplete="off"
							aria-invalid={errors.label !== undefined}
							{...describedBy("label")}
							{...form.register("label")}
							disabled={!canWrite || splitChild}
						/>
						<FieldMessage id="transaction-label-error" error={errors.label} />
					</div>

					{/* After the description, as Sure's `transactions/_form`. */}
					{choice !== null && (
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="transaction-account">{t("transactions.form.account")}</Label>
							<Select
								value={chosenId ?? ""}
								onValueChange={(value) => {
									setChosenId(value);
									setAccountMissing(false);
								}}
							>
								<SelectTrigger
									id="transaction-account"
									className="w-full"
									aria-invalid={accountMissing}
									{...(accountMissing ? { "aria-describedby": "transaction-account-error" } : {})}
								>
									<SelectValue placeholder={t("transactions.form.accountPlaceholder")} />
								</SelectTrigger>
								<SelectContent>
									{choice.accounts.map((option) => (
										<SelectItem key={option.id} value={option.id}>
											{option.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<FieldMessage
								id="transaction-account-error"
								error={accountMissing ? { type: "too_small" } : undefined}
							/>
						</div>
					)}

					<div className="flex flex-col gap-1.5">
						<Label htmlFor="transaction-amount">{t("transactions.form.amount")}</Label>
						<AmountField
							id="transaction-amount"
							value={amount.field.value}
							onChange={amount.field.onChange}
							onBlur={amount.field.onBlur}
							disabled={!canWrite || inSplit}
							{...(tabs ? { nature, onNatureChange: setNature } : {})}
							invalid={errors.amount !== undefined}
							{...(errors.amount === undefined ? {} : { describedBy: "transaction-amount-error" })}
						/>
						<FieldMessage id="transaction-amount-error" error={errors.amount} />
					</div>

					{transaction === null || !canAnnotate ? (
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="transaction-notes">{t("transactions.form.notes")}</Label>
							<textarea
								id="transaction-notes"
								rows={4}
								className="min-h-20 w-full rounded-sm border border-input bg-transparent px-2.5 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive dark:bg-input/30"
								aria-invalid={errors.notes !== undefined}
								{...describedBy("notes")}
								{...form.register("notes")}
							/>
							<FieldMessage id="transaction-notes-error" error={errors.notes} />
						</div>
					) : (
						<BlurNoteField
							id="transaction-notes"
							label={t("transactions.form.notes")}
							initialNote={transaction.notes}
							onSave={(notes) =>
								updateTransaction.mutateAsync({ id: transaction.id, input: { notes } })
							}
							onDirtyChange={setNoteDirty}
						/>
					)}

					{/* A transfer side the dashboard does not count has no category to pick. */}
					{transaction !== null && showsCategory(transaction.amount, transfer) && (
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="transaction-category">{t("transactions.form.category")}</Label>
							<CategoryField
								value={category.field.value}
								onChange={category.field.onChange}
								disabled={splitChild}
								invalid={errors.categoryId !== undefined}
								describedBy={
									errors.categoryId === undefined ? undefined : "transaction-categoryId-error"
								}
							/>
							<FieldMessage id="transaction-categoryId-error" error={errors.categoryId} />
						</div>
					)}

					{/* Never sent: the API refuses it, and only the outflow changes it. */}
					{transaction !== null &&
						transfer !== null &&
						categorySetOnOutflow(transaction.amount, transfer) && (
							<div className="flex flex-col gap-1.5">
								<Label htmlFor="transaction-category">{t("transactions.form.category")}</Label>
								<CategoryField
									value={transfer.counterpartCategoryId}
									onChange={() => undefined}
									invalid={false}
									describedBy={undefined}
									setOnOutflow
								/>
							</div>
						)}

					{/* Sure's drawer shows neither on a transfer side; a proposal's is a standard row. */}
					{transaction !== null && countedTransfer(transfer) === null && (
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="transaction-merchant">{t("transactions.form.merchant")}</Label>
							<MerchantField
								disabled={splitChild}
								value={merchant.field.value}
								onChange={merchant.field.onChange}
								invalid={errors.merchantId !== undefined}
								describedBy={
									errors.merchantId === undefined ? undefined : "transaction-merchantId-error"
								}
							/>
							<FieldMessage id="transaction-merchantId-error" error={errors.merchantId} />
						</div>
					)}

					{transaction !== null && countedTransfer(transfer) === null && (
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="transaction-tags">{t("transactions.form.tags")}</Label>
							<TagsField
								value={tagIds.field.value}
								onChange={tagIds.field.onChange}
								invalid={errors.tagIds !== undefined}
								describedBy={errors.tagIds === undefined ? undefined : "transaction-tagIds-error"}
							/>
							<FieldMessage id="transaction-tagIds-error" error={tagsError} />
						</div>
					)}

					{transaction !== null && canWrite && !inSplit && (
						<div className="flex items-center justify-between gap-4">
							<Label htmlFor="transaction-excluded">{t("transactions.form.excluded")}</Label>
							<Switch
								id="transaction-excluded"
								checked={excluded.field.value}
								onCheckedChange={excluded.field.onChange}
								onBlur={excluded.field.onBlur}
							/>
						</div>
					)}

					{/* Between « Exclure » and the one-time switch, as Sure's settings. */}
					{transaction !== null &&
						canWrite &&
						chosen !== null &&
						(chosen.type === "investment" || chosen.type === "crypto") && (
							<ActivityLabelField
								accountId={chosen.id}
								transactionId={transaction.id}
								value={transaction.investmentActivityLabel}
							/>
						)}

					{transaction !== null && canWrite && !inSplit && (
						<div className="flex items-start justify-between gap-4">
							<div className="flex flex-col gap-1">
								<Label htmlFor="transaction-one-time">
									{t("transactions.form.oneTime", {
										type: t(
											transaction.amount > 0
												? "transactions.form.income"
												: "transactions.form.expense",
										),
									})}
								</Label>
								<p id="transaction-one-time-description" className="text-sm text-muted-foreground">
									{t("transactions.form.oneTimeDescription")}
								</p>
							</div>
							<Switch
								id="transaction-one-time"
								aria-describedby="transaction-one-time-description"
								checked={oneTime.field.value}
								onCheckedChange={oneTime.field.onChange}
								onBlur={oneTime.field.onBlur}
							/>
						</div>
					)}
				</fieldset>

				{transaction !== null && (
					<TransactionAttachments transaction={transaction} editable={canAnnotate} />
				)}
			</form>

			<SheetFooter className="shrink-0 flex-row items-center justify-between border-t">
				{transaction === null || splitChild || !canWrite ? (
					<span />
				) : (
					<Button type="button" variant="destructive" onClick={() => setConfirmingDelete(true)}>
						{t("transactions.delete.action")}
					</Button>
				)}
				<div className="flex gap-2">
					<Button type="button" variant="outline" onClick={onCancel}>
						{canAnnotate ? t("common.cancel") : t("common.close")}
					</Button>
					{canAnnotate && (
						<Button type="submit" form="transaction-form" disabled={isSubmitting}>
							{t("transactions.form.save")}
						</Button>
					)}
				</div>
			</SheetFooter>

			{transaction !== null && (
				<ConfirmDialog
					open={confirmingDelete}
					onOpenChange={setConfirmingDelete}
					title={t("transactions.delete.title", { label: transaction.label })}
					description={[
						t(
							splitParent
								? "transactions.delete.splitDescription"
								: "transactions.delete.description",
							{
								amount: formatMoney({ amount: transaction.amount, currency: transaction.currency }),
							},
						),
						...(goingAttachmentCount === 0
							? []
							: [t("transactions.delete.attachments", { count: goingAttachmentCount })]),
					].join(" ")}
					confirmLabel={t("transactions.delete.action")}
					destructive
					pending={deleteTransaction.isPending || attachmentCountUnknown}
					onConfirm={() => void remove()}
				/>
			)}
		</>
	);
}
