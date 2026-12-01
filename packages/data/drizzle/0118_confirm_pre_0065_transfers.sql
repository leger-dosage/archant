-- 0065 gave every transfer that existed `pending`, hand-paired ones included,
-- and a pending transfer now counts as its two lines until confirmed. Sure
-- creates a hand match confirmed and only ever proposes auto-matches, so its
-- own backfill touched unreviewed suggestions alone; Archant cannot tell the
-- two apart before 0065, so it confirms every transfer older than 0065 and
-- historical totals stay what they were.
--
-- 1791531101685 is 0065's `when` in the journal, the `created_at` drizzle
-- records for it in `__drizzle_migrations`: drizzle stores when a migration
-- was written, never when it was applied. A transfer the previous version
-- made between that moment and the upgrade stays pending, to be reviewed
-- like any proposal; none made by a version that knows the status is
-- confirmed by mistake.
--
-- Each pair then takes what `confirmSides` gives a confirmation in the app:
-- neither side is one-time, and a contribution's outflow without a category
-- takes « Contributions aux investissements », in the household's language,
-- created if the household has none, as `categoryIdFor` does.
INSERT INTO `categories` (`id`, `name`, `color`, `icon`, `parent_id`, `created_at`, `updated_at`)
SELECT
	lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + abs(random()) % 4, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
	`wanted`.`name`,
	'#0d9488',
	'trending-up',
	NULL,
	cast(unixepoch('subsecond') * 1000 as integer),
	cast(unixepoch('subsecond') * 1000 as integer)
FROM (
	SELECT CASE
		WHEN (SELECT `value` FROM `settings` WHERE `key` = 'locale') = 'en' THEN 'Investment Contributions'
		ELSE 'Contributions aux investissements'
	END AS `name`
) AS `wanted`
WHERE NOT EXISTS (
		SELECT 1 FROM `categories` WHERE lower(`categories`.`name`) = lower(`wanted`.`name`)
	)
	AND EXISTS (
		SELECT 1
		FROM `transfers`
		INNER JOIN `transactions` ON `transactions`.`entry_id` = `transfers`.`outflow_transaction_id`
		WHERE `transfers`.`status` = 'pending'
			AND `transfers`.`created_at` < 1791531101685
			AND `transfers`.`kind` = 'investment_contribution'
			AND `transactions`.`category_id` IS NULL
	);
--> statement-breakpoint
UPDATE `transactions`
SET
	`category_id` = (
		SELECT `id` FROM `categories`
		WHERE lower(`name`) = lower(CASE
			WHEN (SELECT `value` FROM `settings` WHERE `key` = 'locale') = 'en' THEN 'Investment Contributions'
			ELSE 'Contributions aux investissements'
		END)
		ORDER BY `created_at`, `id`
		LIMIT 1
	),
	`category_origin` = 'rule'
WHERE `category_id` IS NULL
	AND `entry_id` IN (
		SELECT `outflow_transaction_id` FROM `transfers`
		WHERE `status` = 'pending'
			AND `created_at` < 1791531101685
			AND `kind` = 'investment_contribution'
	);
--> statement-breakpoint
UPDATE `transactions`
SET `one_time` = 0
WHERE `one_time` = 1
	AND `entry_id` IN (
		SELECT `outflow_transaction_id` FROM `transfers`
		WHERE `status` = 'pending' AND `created_at` < 1791531101685
		UNION ALL
		SELECT `inflow_transaction_id` FROM `transfers`
		WHERE `status` = 'pending' AND `created_at` < 1791531101685
	);
--> statement-breakpoint
UPDATE `transfers`
SET `status` = 'confirmed'
WHERE `status` = 'pending' AND `created_at` < 1791531101685;
