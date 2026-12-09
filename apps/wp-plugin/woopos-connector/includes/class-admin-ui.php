<?php

if (!defined('ABSPATH')) {
    exit;
}

class WooPOS_Admin_UI
{
    public static function init(): void
    {
        // Search by _woopos_receipt_no in legacy and HPOS order screens.
        add_filter('woocommerce_shop_order_search_fields', [self::class, 'add_receipt_search_field']);

        // Show POS badge in HPOS & legacy order lists.
        add_filter('manage_woocommerce_page_wc-orders_columns', [self::class, 'add_pos_column']);
        add_action('manage_woocommerce_page_wc-orders_custom_column', [self::class, 'render_pos_column'], 10, 2);
        add_filter('manage_edit-shop_order_columns', [self::class, 'add_pos_column']);
        add_action('manage_shop_order_posts_custom_column', [self::class, 'render_pos_column_legacy'], 10, 2);

        add_action('admin_menu', [self::class, 'register_menu']);
    }

    public static function add_receipt_search_field(array $fields): array
    {
        $fields[] = '_woopos_receipt_no';
        $fields[] = '_woopos_sale_id';
        return $fields;
    }

    public static function add_pos_column(array $columns): array
    {
        $columns['woopos_channel'] = 'Channel';
        $columns['woopos_cashier'] = 'Cashier';
        return $columns;
    }

    public static function render_pos_column(string $column, $order): void
    {
        if (!($order instanceof WC_Order) || !$order->get_meta('_woopos_sale_id')) {
            return;
        }
        if ($column === 'woopos_channel') {
            $receipt = esc_html((string) $order->get_meta('_woopos_receipt_no'));
            echo '<span class="order-status status-processing"><span>POS</span></span>';
            if ($receipt !== '') {
                echo ' <small>' . $receipt . '</small>';
            }
            return;
        }
        if ($column === 'woopos_cashier') {
            $name = (string) $order->get_meta('_woopos_cashier_name');
            if ($name === '') {
                $cashier_id = (string) $order->get_meta('_woopos_cashier_id');
                if ($cashier_id !== '' && is_numeric($cashier_id)) {
                    $user = get_userdata((int) $cashier_id);
                    if ($user instanceof WP_User) {
                        $name = trim($user->first_name . ' ' . $user->last_name) ?: $user->display_name;
                    } else {
                        $name = $cashier_id;
                    }
                }
            }
            echo $name !== '' ? esc_html($name) : '<span class="na">&ndash;</span>';
        }
    }

    public static function render_pos_column_legacy(string $column, int $post_id): void
    {
        if ($column === 'woopos_channel' || $column === 'woopos_cashier') {
            $order = wc_get_order($post_id);
            self::render_pos_column($column, $order);
        }
    }

    public static function register_menu(): void
    {
        add_submenu_page(
            'woocommerce',
            'WooPOS Connector',
            'WooPOS',
            'manage_woocommerce',
            'woopos-connector',
            [self::class, 'render_page']
        );
    }

    public static function render_page(): void
    {
        global $wpdb;
        if (isset($_POST['woopos_regenerate_secret']) && check_admin_referer('woopos_regenerate_secret_action')) {
            update_option('woopos_connector_hmac_secret', bin2hex(random_bytes(32)), false);
            echo '<div class="notice notice-success"><p>New clean hex HMAC secret generated. Copy it into your WooPOS terminal Settings and save.</p></div>';
        }
        $secret = (string) get_option('woopos_connector_hmac_secret', '');
        $conflicts = $wpdb->get_results("SELECT * FROM {$wpdb->prefix}woopos_conflicts ORDER BY id DESC LIMIT 50");

        echo '<div class="wrap"><h1>WooPOS Connector</h1>';
        echo '<h2>Terminal HMAC Secret</h2>';
        echo '<p>Configure this secret in the Windows WooPOS terminal (stored via DPAPI). Exclude <code>/wp-json/woopos/*</code> from SiteGround SG Optimizer &amp; SG Security.</p>';
        echo '<p><code>' . esc_html($secret) . '</code></p>';
        echo '<form method="post" style="margin-top:8px;">';
        wp_nonce_field('woopos_regenerate_secret_action');
        echo '<button type="submit" name="woopos_regenerate_secret" value="1" class="button">Regenerate Clean Hex Secret</button>';
        echo '</form>';
        echo '<h2>Recent Sync Conflicts</h2>';
        echo '<table class="widefat striped"><thead><tr><th>ID</th><th>Sale ID</th><th>WC Order</th><th>Type</th><th>Expected</th><th>Observed</th><th>Status</th></tr></thead><tbody>';
        if (empty($conflicts)) {
            echo '<tr><td colspan="7">No conflicts recorded.</td></tr>';
        } else {
            foreach ($conflicts as $row) {
                echo '<tr><td>' . esc_html((string) $row->id) . '</td><td>' . esc_html((string) $row->sale_id) . '</td><td>#' . esc_html((string) $row->wc_order_id) . '</td><td>' . esc_html((string) $row->conflict_type) . '</td><td>' . esc_html((string) $row->expected_value) . '</td><td>' . esc_html((string) $row->observed_value) . '</td><td>' . esc_html((string) $row->status) . '</td></tr>';
            }
        }
        echo '</tbody></table></div>';
    }
}
