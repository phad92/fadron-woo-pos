<?php

if (!defined('ABSPATH')) {
    exit;
}

class WooPOS_Email_Marketing
{
    public static function init(): void
    {
        $email_hooks = [
            'woocommerce_email_enabled_customer_completed_order',
            'woocommerce_email_enabled_customer_processing_order',
            'woocommerce_email_enabled_customer_on_hold_order',
            'woocommerce_email_enabled_customer_invoice',
            'woocommerce_email_enabled_customer_note',
            'woocommerce_email_enabled_customer_refunded_order',
        ];

        foreach ($email_hooks as $hook) {
            add_filter($hook, [self::class, 'suppress_pos_email'], 10, 2);
        }

        add_filter('woocommerce_email_recipient_customer_completed_order', [self::class, 'clear_recipient'], 10, 2);
        add_filter('woocommerce_email_recipient_customer_processing_order', [self::class, 'clear_recipient'], 10, 2);

        // Exclude POS orders from Mailchimp & HubSpot syncs.
        add_filter('mailchimp_should_push_order', [self::class, 'exclude_pos_order'], 10, 2);
        add_filter('hubwoo_is_order_syncable', [self::class, 'exclude_pos_order_by_id'], 10, 2);
    }

    public static function is_pos_order($order): bool
    {
        return $order instanceof WC_Order && (string) $order->get_meta('_woopos_sale_id') !== '';
    }

    public static function suppress_pos_email(bool $enabled, $order): bool
    {
        return self::is_pos_order($order) ? false : $enabled;
    }

    public static function clear_recipient(string $recipient, $order): string
    {
        return self::is_pos_order($order) ? '' : $recipient;
    }

    public static function exclude_pos_order(bool $should_push, $order): bool
    {
        return self::is_pos_order($order) ? false : $should_push;
    }

    public static function exclude_pos_order_by_id(bool $syncable, int $order_id): bool
    {
        $order = wc_get_order($order_id);
        return self::is_pos_order($order) ? false : $syncable;
    }
}
