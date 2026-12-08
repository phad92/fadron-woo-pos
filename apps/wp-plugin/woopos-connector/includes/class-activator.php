<?php

if (!defined('ABSPATH')) {
    exit;
}

class WooPOS_Activator
{
    public static function activate(): void
    {
        global $wpdb;
        require_once ABSPATH . 'wp-admin/includes/upgrade.php';

        $charset = $wpdb->get_charset_collate();

        $locks_table = $wpdb->prefix . 'woopos_sale_locks';
        $shifts_table = $wpdb->prefix . 'woopos_shifts';
        $conflicts_table = $wpdb->prefix . 'woopos_conflicts';
        $audit_table = $wpdb->prefix . 'woopos_audit_logs';

        $sql_locks = "CREATE TABLE {$locks_table} (
            sale_id varchar(64) NOT NULL,
            wc_order_id bigint(20) unsigned NOT NULL,
            created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (sale_id),
            KEY wc_order_id (wc_order_id)
        ) {$charset};";

        $sql_shifts = "CREATE TABLE {$shifts_table} (
            id varchar(64) NOT NULL,
            terminal_id varchar(64) NOT NULL,
            cashier_id varchar(64) NOT NULL,
            opening_float_minor bigint(20) NOT NULL DEFAULT 0,
            cash_paid_out_minor bigint(20) NOT NULL DEFAULT 0,
            closing_cash_minor bigint(20) DEFAULT NULL,
            opened_at datetime NOT NULL,
            closed_at datetime DEFAULT NULL,
            PRIMARY KEY (id),
            KEY terminal_id (terminal_id)
        ) {$charset};";

        $sql_conflicts = "CREATE TABLE {$conflicts_table} (
            id bigint(20) unsigned NOT NULL AUTO_INCREMENT,
            sale_id varchar(64) NOT NULL,
            wc_order_id bigint(20) unsigned NOT NULL,
            conflict_type varchar(32) NOT NULL,
            expected_value varchar(128) NOT NULL,
            observed_value varchar(128) NOT NULL,
            status varchar(32) NOT NULL DEFAULT 'NEEDS_PHYSICAL_AUDIT',
            created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
            resolved_at datetime DEFAULT NULL,
            PRIMARY KEY (id),
            KEY sale_id (sale_id),
            KEY status (status)
        ) {$charset};";

        $sql_audit = "CREATE TABLE {$audit_table} (
            id varchar(64) NOT NULL,
            terminal_id varchar(64) NOT NULL,
            actor_id varchar(64) NOT NULL,
            action varchar(64) NOT NULL,
            payload longtext DEFAULT NULL,
            created_at datetime NOT NULL,
            PRIMARY KEY (id),
            KEY terminal_id (terminal_id)
        ) {$charset};";

        dbDelta($sql_locks);
        dbDelta($sql_shifts);
        dbDelta($sql_conflicts);
        dbDelta($sql_audit);

        if (!get_option('woopos_connector_hmac_secret')) {
            update_option('woopos_connector_hmac_secret', wp_generate_password(48, true, true), false);
        }
    }
}
