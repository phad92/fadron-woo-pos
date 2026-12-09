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

        if (isset($_POST['woopos_save_cashier']) && check_admin_referer('woopos_save_cashier_action')) {
            $user_id = isset($_POST['woopos_user_id']) ? (int) $_POST['woopos_user_id'] : 0;
            $surname = sanitize_text_field((string) ($_POST['woopos_surname'] ?? ''));
            $othernames = sanitize_text_field((string) ($_POST['woopos_othernames'] ?? ''));
            $phone = sanitize_text_field((string) ($_POST['woopos_phone'] ?? ''));
            $role = ($_POST['woopos_role'] ?? '') === 'supervisor' ? 'supervisor' : 'cashier';
            $pin = trim((string) ($_POST['woopos_pin'] ?? ''));

            if (!preg_match('/^\d{4,8}$/', $pin)) {
                echo '<div class="notice notice-error"><p>PIN must be 4 to 8 digits.</p></div>';
            } else {
                if ($user_id <= 0) {
                    if ($surname === '' || $othernames === '') {
                        echo '<div class="notice notice-error"><p>Surname and Other Names are required when creating a new cashier.</p></div>';
                    } else {
                        $login_base = sanitize_user(strtolower($othernames . '.' . $surname), true) ?: 'cashier';
                        $login = $login_base;
                        $suffix = 1;
                        while (username_exists($login)) {
                            $login = $login_base . $suffix;
                            $suffix++;
                        }
                        $created = wp_insert_user([
                            'user_login' => $login,
                            'user_pass' => wp_generate_password(24, true, true),
                            'first_name' => $othernames,
                            'last_name' => $surname,
                            'display_name' => trim($othernames . ' ' . $surname),
                            'role' => 'subscriber',
                        ]);
                        if (is_wp_error($created)) {
                            echo '<div class="notice notice-error"><p>' . esc_html($created->get_error_message()) . '</p></div>';
                        } else {
                            $user_id = (int) $created;
                        }
                    }
                } elseif ($surname !== '' || $othernames !== '') {
                    if ($surname !== '') {
                        update_user_meta($user_id, 'last_name', $surname);
                    }
                    if ($othernames !== '') {
                        update_user_meta($user_id, 'first_name', $othernames);
                    }
                    if ($surname !== '' && $othernames !== '') {
                        wp_update_user(['ID' => $user_id, 'display_name' => trim($othernames . ' ' . $surname)]);
                    }
                }

                if ($user_id > 0) {
                    $salt = 'hmac-sha256:' . bin2hex(random_bytes(16));
                    $verifier = hash_hmac('sha256', $pin . ':' . $secret, $salt);
                    update_user_meta($user_id, '_woopos_role', $role);
                    update_user_meta($user_id, '_woopos_status', 'active');
                    if ($phone !== '') {
                        update_user_meta($user_id, '_woopos_phone', $phone);
                    }
                    update_user_meta($user_id, '_woopos_offline_salt', $salt);
                    update_user_meta($user_id, '_woopos_offline_verifier', $verifier);
                    echo '<div class="notice notice-success"><p>POS cashier saved. Click Sync on the desktop terminal to pull updated cashiers.</p></div>';
                }
            }
        }

        if (isset($_POST['woopos_toggle_cashier_id']) && check_admin_referer('woopos_toggle_cashier_action')) {
            $tid = (int) $_POST['woopos_toggle_cashier_id'];
            $next_status = ($_POST['woopos_next_status'] ?? '') === 'revoked' ? 'revoked' : 'active';
            if ($tid > 0) {
                update_user_meta($tid, '_woopos_status', $next_status);
                echo '<div class="notice notice-success"><p>Cashier status updated to ' . esc_html($next_status) . '.</p></div>';
            }
        }

        $conflicts = $wpdb->get_results("SELECT * FROM {$wpdb->prefix}woopos_conflicts ORDER BY id DESC LIMIT 50");
        $pos_cashiers = get_users([
            'meta_key' => '_woopos_offline_verifier',
            'meta_compare' => 'EXISTS',
        ]);
        $all_users = get_users(['orderby' => 'display_name']);

        echo '<div class="wrap"><h1>WooPOS Connector</h1>';
        echo '<h2>Terminal HMAC Secret</h2>';
        echo '<p>Configure this secret in the Windows WooPOS terminal (stored via DPAPI). Exclude <code>/wp-json/woopos/*</code> from SiteGround SG Optimizer &amp; SG Security.</p>';
        echo '<p><code>' . esc_html($secret) . '</code></p>';
        echo '<form method="post" style="margin-top:8px;">';
        wp_nonce_field('woopos_regenerate_secret_action');
        echo '<button type="submit" name="woopos_regenerate_secret" value="1" class="button">Regenerate Clean Hex Secret</button>';
        echo '</form>';

        echo '<h2 style="margin-top:24px;">POS Cashiers &amp; Supervisors</h2>';
        echo '<p>Cashiers configured here are synced to terminals during bootstrap and incremental sync.</p>';
        echo '<table class="widefat striped" style="max-width:900px;margin-bottom:16px;"><thead><tr><th>ID</th><th>Name</th><th>Phone</th><th>Role</th><th>Status</th><th>Action</th></tr></thead><tbody>';
        if (empty($pos_cashiers)) {
            echo '<tr><td colspan="6">No POS cashiers configured in WordPress yet.</td></tr>';
        } else {
            foreach ($pos_cashiers as $u) {
                $c_role = (string) ($u->get('_woopos_role') ?: 'cashier');
                $c_status = (string) ($u->get('_woopos_status') ?: 'active');
                $c_phone = (string) get_user_meta($u->ID, '_woopos_phone', true);
                $c_name = trim($u->first_name . ' ' . $u->last_name) ?: $u->display_name;
                $next_st = $c_status === 'active' ? 'revoked' : 'active';
                $btn_lbl = $c_status === 'active' ? 'Revoke' : 'Activate';
                echo '<tr><td>' . esc_html((string) $u->ID) . '</td><td>' . esc_html($c_name) . '</td><td>' . esc_html($c_phone ?: '—') . '</td><td>' . esc_html($c_role) . '</td><td>' . esc_html($c_status) . '</td><td>';
                echo '<form method="post" style="display:inline;">';
                wp_nonce_field('woopos_toggle_cashier_action');
                echo '<input type="hidden" name="woopos_toggle_cashier_id" value="' . esc_attr((string) $u->ID) . '" />';
                echo '<input type="hidden" name="woopos_next_status" value="' . esc_attr($next_st) . '" />';
                echo '<button type="submit" class="button button-small">' . esc_html($btn_lbl) . '</button>';
                echo '</form></td></tr>';
            }
        }
        echo '</tbody></table>';

        echo '<h3>Add / Update POS Cashier</h3>';
        echo '<form method="post" style="max-width:520px;background:#fff;padding:14px;border:1px solid #ccd0d4;">';
        wp_nonce_field('woopos_save_cashier_action');
        echo '<table class="form-table"><tbody>';
        echo '<tr><th><label for="woopos_user_id">WordPress User</label></th><td><select name="woopos_user_id" id="woopos_user_id"><option value="0">— Create new cashier user —</option>';
        foreach ($all_users as $u) {
            echo '<option value="' . esc_attr((string) $u->ID) . '">' . esc_html($u->display_name . ' (' . $u->user_login . ')') . '</option>';
        }
        echo '</select></td></tr>';
        echo '<tr><th><label for="woopos_surname">Surname</label></th><td><input type="text" name="woopos_surname" id="woopos_surname" class="regular-text" placeholder="e.g. Mensah" /></td></tr>';
        echo '<tr><th><label for="woopos_othernames">Other Names</label></th><td><input type="text" name="woopos_othernames" id="woopos_othernames" class="regular-text" placeholder="e.g. Ama" /></td></tr>';
        echo '<tr><th><label for="woopos_phone">Phone</label></th><td><input type="text" name="woopos_phone" id="woopos_phone" class="regular-text" placeholder="e.g. 0240000001" /></td></tr>';
        echo '<tr><th><label for="woopos_role">POS Role</label></th><td><select name="woopos_role" id="woopos_role"><option value="cashier">Cashier</option><option value="supervisor">Supervisor</option></select></td></tr>';
        echo '<tr><th><label for="woopos_pin">POS PIN (4–8 digits)</label></th><td><input type="password" name="woopos_pin" id="woopos_pin" pattern="[0-9]{4,8}" required class="regular-text" /></td></tr>';
        echo '</tbody></table>';
        echo '<p><button type="submit" name="woopos_save_cashier" value="1" class="button button-primary">Save POS Cashier</button></p>';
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
