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
                $name = self::resolve_cashier_label($cashier_id);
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
        add_submenu_page(
            'woocommerce',
            'WooPOS Reports',
            'WooPOS Reports',
            'manage_woocommerce',
            'woopos-reports',
            [self::class, 'render_reports_page']
        );
    }

    private static function resolve_cashier_label(string $cashier_id): string
    {
        static $cache = [];
        if ($cashier_id === '') {
            return '—';
        }
        if (isset($cache[$cashier_id])) {
            return $cache[$cashier_id];
        }
        $name = $cashier_id;
        $user = null;
        if (is_numeric($cashier_id)) {
            $u = get_userdata((int) $cashier_id);
            if ($u instanceof WP_User) {
                $user = $u;
            }
        } else {
            $matched = get_users([
                'meta_key' => '_woopos_local_id',
                'meta_value' => $cashier_id,
                'number' => 1,
            ]);
            if (!empty($matched) && $matched[0] instanceof WP_User) {
                $user = $matched[0];
            } else {
                $by_login = get_user_by('login', $cashier_id);
                if ($by_login instanceof WP_User) {
                    $user = $by_login;
                }
            }
        }
        if ($user instanceof WP_User) {
            $name = trim($user->first_name . ' ' . $user->last_name) ?: $user->display_name;
        }
        $cache[$cashier_id] = $name;
        return $name;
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

            if ($pin !== '' && !preg_match('/^\d{4,8}$/', $pin)) {
                echo '<div class="notice notice-error"><p>PIN must be 4 to 8 digits.</p></div>';
            } elseif ($user_id <= 0 && $pin === '') {
                echo '<div class="notice notice-error"><p>PIN is required when creating a new cashier.</p></div>';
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
                    update_user_meta($user_id, '_woopos_role', $role);
                    if (!get_user_meta($user_id, '_woopos_status', true)) {
                        update_user_meta($user_id, '_woopos_status', 'active');
                    }
                    if ($phone !== '') {
                        update_user_meta($user_id, '_woopos_phone', $phone);
                    }
                    if ($pin !== '') {
                        $salt = 'hmac-sha256:' . bin2hex(random_bytes(16));
                        $verifier = hash_hmac('sha256', $pin . ':' . $secret, $salt);
                        update_user_meta($user_id, '_woopos_offline_salt', $salt);
                        update_user_meta($user_id, '_woopos_offline_verifier', $verifier);
                    }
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
                echo '<form method="post" style="display:inline;margin-right:6px;">';
                wp_nonce_field('woopos_toggle_cashier_action');
                echo '<input type="hidden" name="woopos_toggle_cashier_id" value="' . esc_attr((string) $u->ID) . '" />';
                echo '<input type="hidden" name="woopos_next_status" value="' . esc_attr($next_st) . '" />';
                echo '<button type="submit" class="button button-small">' . esc_html($btn_lbl) . '</button>';
                echo '</form>';
                echo '<a class="button button-small" href="' . esc_url(admin_url('admin.php?page=woopos-connector&edit_user=' . $u->ID)) . '">Edit</a>';
                echo '</td></tr>';
            }
        }
        echo '</tbody></table>';

        $edit_uid = isset($_GET['edit_user']) ? (int) $_GET['edit_user'] : 0;
        $edit_user = $edit_uid > 0 ? get_userdata($edit_uid) : false;
        $edit_surname = $edit_user instanceof WP_User ? (string) $edit_user->last_name : '';
        $edit_othernames = $edit_user instanceof WP_User ? (string) $edit_user->first_name : '';
        $edit_phone = $edit_user instanceof WP_User ? (string) get_user_meta($edit_user->ID, '_woopos_phone', true) : '';
        $edit_role = $edit_user instanceof WP_User ? (string) ($edit_user->get('_woopos_role') ?: 'cashier') : 'cashier';

        echo '<h3>' . ($edit_user instanceof WP_User ? 'Edit POS Cashier #' . esc_html((string) $edit_user->ID) : 'Add / Update POS Cashier') . '</h3>';
        echo '<form method="post" style="max-width:520px;background:#fff;padding:14px;border:1px solid #ccd0d4;">';
        wp_nonce_field('woopos_save_cashier_action');
        echo '<table class="form-table"><tbody>';
        echo '<tr><th><label for="woopos_user_id">WordPress User</label></th><td><select name="woopos_user_id" id="woopos_user_id"><option value="0">— Create new cashier user —</option>';
        foreach ($all_users as $u) {
            echo '<option value="' . esc_attr((string) $u->ID) . '"' . selected($edit_uid, $u->ID, false) . '>' . esc_html($u->display_name . ' (' . $u->user_login . ')') . '</option>';
        }
        echo '</select></td></tr>';
        echo '<tr><th><label for="woopos_surname">Surname</label></th><td><input type="text" name="woopos_surname" id="woopos_surname" class="regular-text" value="' . esc_attr($edit_surname) . '" placeholder="e.g. Mensah" /></td></tr>';
        echo '<tr><th><label for="woopos_othernames">Other Names</label></th><td><input type="text" name="woopos_othernames" id="woopos_othernames" class="regular-text" value="' . esc_attr($edit_othernames) . '" placeholder="e.g. Ama" /></td></tr>';
        echo '<tr><th><label for="woopos_phone">Phone</label></th><td><input type="text" name="woopos_phone" id="woopos_phone" class="regular-text" value="' . esc_attr($edit_phone) . '" placeholder="e.g. 0240000001" /></td></tr>';
        echo '<tr><th><label for="woopos_role">POS Role</label></th><td><select name="woopos_role" id="woopos_role"><option value="cashier"' . selected($edit_role, 'cashier', false) . '>Cashier</option><option value="supervisor"' . selected($edit_role, 'supervisor', false) . '>Supervisor</option></select></td></tr>';
        echo '<tr><th><label for="woopos_pin">POS PIN (4–8 digits)</label></th><td><input type="password" name="woopos_pin" id="woopos_pin" pattern="[0-9]{4,8}"' . ($edit_uid > 0 ? ' placeholder="Leave blank to keep current PIN"' : ' required') . ' class="regular-text" /></td></tr>';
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

    public static function render_reports_page(): void
    {
        global $wpdb;
        $from_date = isset($_GET['from']) && preg_match('/^\d{4}-\d{2}-\d{2}$/', (string) $_GET['from'])
            ? (string) $_GET['from']
            : gmdate('Y-m-d', strtotime('-30 days'));
        $to_date = isset($_GET['to']) && preg_match('/^\d{4}-\d{2}-\d{2}$/', (string) $_GET['to'])
            ? (string) $_GET['to']
            : gmdate('Y-m-d');
        $terminal_filter = isset($_GET['terminal']) ? sanitize_text_field((string) $_GET['terminal']) : '';

        $order_args = [
            'limit' => 500,
            'orderby' => 'date',
            'order' => 'DESC',
            'date_created' => $from_date . '...' . $to_date,
            'meta_query' => [
                [
                    'key' => '_woopos_sale_id',
                    'compare' => 'EXISTS',
                ],
            ],
        ];
        if ($terminal_filter !== '') {
            $order_args['meta_query'][] = [
                'key' => '_woopos_terminal_id',
                'value' => $terminal_filter,
            ];
        }
        $orders = wc_get_orders($order_args);

        $gross_total = 0.0;
        $tax_total = 0.0;
        $cash_total = 0.0;
        $momo_total = 0.0;
        $cash_count = 0;
        $momo_count = 0;
        $by_cashier = [];

        foreach ($orders as $order) {
            if (!($order instanceof WC_Order)) {
                continue;
            }
            $total = (float) $order->get_total();
            $tax = (float) $order->get_total_tax();
            $method = strtoupper((string) $order->get_meta('_woopos_payment_method'));
            if ($method === '') {
                $method = $order->get_payment_method() === 'momo' ? 'MOMO' : 'CASH';
            }
            $cid = (string) $order->get_meta('_woopos_cashier_id');
            $cname = (string) $order->get_meta('_woopos_cashier_name');
            if ($cname === '') {
                $cname = self::resolve_cashier_label($cid);
            }

            $gross_total += $total;
            $tax_total += $tax;
            if ($method === 'MOMO') {
                $momo_total += $total;
                $momo_count++;
            } else {
                $cash_total += $total;
                $cash_count++;
            }

            $key = $cid !== '' ? $cid : $cname;
            if (!isset($by_cashier[$key])) {
                $by_cashier[$key] = [
                    'name' => $cname,
                    'orders' => 0,
                    'cash' => 0.0,
                    'momo' => 0.0,
                    'gross' => 0.0,
                ];
            }
            $by_cashier[$key]['orders']++;
            $by_cashier[$key]['gross'] += $total;
            if ($method === 'MOMO') {
                $by_cashier[$key]['momo'] += $total;
            } else {
                $by_cashier[$key]['cash'] += $total;
            }
        }

        $shifts_table = $wpdb->prefix . 'woopos_shifts';
        $audit_table = $wpdb->prefix . 'woopos_audit_logs';
        $conflicts_table = $wpdb->prefix . 'woopos_conflicts';

        $shifts_sql = $terminal_filter !== ''
            ? $wpdb->prepare("SELECT * FROM {$shifts_table} WHERE terminal_id = %s ORDER BY opened_at DESC LIMIT 500", $terminal_filter)
            : "SELECT * FROM {$shifts_table} ORDER BY opened_at DESC LIMIT 500";
        $shifts = $wpdb->get_results($shifts_sql);

        $audits_sql = $terminal_filter !== ''
            ? $wpdb->prepare("SELECT * FROM {$audit_table} WHERE terminal_id = %s ORDER BY created_at DESC LIMIT 500", $terminal_filter)
            : "SELECT * FROM {$audit_table} ORDER BY created_at DESC LIMIT 500";
        $audits = $wpdb->get_results($audits_sql);

        $stock_sql = $terminal_filter !== ''
            ? $wpdb->prepare("SELECT * FROM {$audit_table} WHERE action = 'STOCK_MOVEMENT_APPLIED' AND terminal_id = %s ORDER BY created_at DESC LIMIT 500", $terminal_filter)
            : "SELECT * FROM {$audit_table} WHERE action = 'STOCK_MOVEMENT_APPLIED' ORDER BY created_at DESC LIMIT 500";
        $stock_movements = $wpdb->get_results($stock_sql);

        $open_conflicts = (int) $wpdb->get_var("SELECT COUNT(*) FROM {$conflicts_table} WHERE status = 'NEEDS_PHYSICAL_AUDIT'");

        echo '<div class="wrap"><h1>WooPOS Reports</h1>';
        echo '<form method="get" style="display:flex;gap:10px;align-items:end;margin:12px 0 18px;flex-wrap:wrap;">';
        echo '<input type="hidden" name="page" value="woopos-reports" />';
        echo '<label>From<br><input type="date" name="from" value="' . esc_attr($from_date) . '" /></label>';
        echo '<label>To<br><input type="date" name="to" value="' . esc_attr($to_date) . '" /></label>';
        echo '<label>Terminal<br><input type="text" name="terminal" value="' . esc_attr($terminal_filter) . '" placeholder="All terminals" /></label>';
        echo '<button type="submit" class="button button-primary">Apply Filter</button>';
        echo '</form>';

        echo '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:20px;">';
        echo '<div style="background:#fff;border:1px solid #ccd0d4;padding:12px;"><strong>POS Gross Sales</strong><div style="font-size:20px;margin-top:4px;">' . esc_html(number_format($gross_total, 2)) . '</div><small>' . esc_html((string) count($orders)) . ' orders</small></div>';
        echo '<div style="background:#fff;border:1px solid #ccd0d4;padding:12px;"><strong>Cash Sales</strong><div style="font-size:20px;margin-top:4px;">' . esc_html(number_format($cash_total, 2)) . '</div><small>' . esc_html((string) $cash_count) . ' orders</small></div>';
        echo '<div style="background:#fff;border:1px solid #ccd0d4;padding:12px;"><strong>Mobile Money Sales</strong><div style="font-size:20px;margin-top:4px;">' . esc_html(number_format($momo_total, 2)) . '</div><small>' . esc_html((string) $momo_count) . ' orders</small></div>';
        echo '<div style="background:#fff;border:1px solid #ccd0d4;padding:12px;"><strong>Taxes Collected</strong><div style="font-size:20px;margin-top:4px;">' . esc_html(number_format($tax_total, 2)) . '</div><small>NHIL + GETFund + VAT</small></div>';
        echo '<div style="background:#fff;border:1px solid #ccd0d4;padding:12px;"><strong>Open Sync Conflicts</strong><div style="font-size:20px;margin-top:4px;">' . esc_html((string) $open_conflicts) . '</div><small>' . esc_html((string) count($shifts)) . ' synced shifts</small></div>';
        echo '</div>';

        echo '<h2>Sales by Cashier</h2>';
        echo '<table id="woopos-rep-cashiers" class="widefat striped" style="margin-bottom:8px;"><thead><tr><th>Cashier</th><th>Orders</th><th>Cash</th><th>Mobile Money</th><th>Gross Total</th></tr></thead><tbody>';
        if (empty($by_cashier)) {
            echo '<tr data-empty="1"><td colspan="5">No POS orders in the selected range.</td></tr>';
        } else {
            foreach ($by_cashier as $row) {
                echo '<tr><td>' . esc_html($row['name']) . '</td><td>' . esc_html((string) $row['orders']) . '</td><td>' . esc_html(number_format($row['cash'], 2)) . '</td><td>' . esc_html(number_format($row['momo'], 2)) . '</td><td><strong>' . esc_html(number_format($row['gross'], 2)) . '</strong></td></tr>';
            }
        }
        echo '</tbody></table>';

        echo '<h2>Synced Shifts / Z-Reports</h2>';
        echo '<table id="woopos-rep-shifts" class="widefat striped" style="margin-bottom:8px;"><thead><tr><th>Shift ID</th><th>Terminal</th><th>Cashier</th><th>Opening Float</th><th>Cash Paid Out</th><th>Closing Cash</th><th>Opened</th><th>Closed</th></tr></thead><tbody>';
        if (empty($shifts)) {
            echo '<tr data-empty="1"><td colspan="8">No synced shifts recorded yet.</td></tr>';
        } else {
            foreach ($shifts as $s) {
                $closing = $s->closing_cash_minor !== null ? number_format(((int) $s->closing_cash_minor) / 100, 2) : 'Open';
                echo '<tr><td><code>' . esc_html(substr((string) $s->id, 0, 8)) . '</code></td><td>' . esc_html((string) $s->terminal_id) . '</td><td>' . esc_html(self::resolve_cashier_label((string) $s->cashier_id)) . '</td><td>' . esc_html(number_format(((int) $s->opening_float_minor) / 100, 2)) . '</td><td>' . esc_html(number_format(((int) $s->cash_paid_out_minor) / 100, 2)) . '</td><td>' . esc_html($closing) . '</td><td>' . esc_html((string) $s->opened_at) . '</td><td>' . esc_html((string) ($s->closed_at ?: '—')) . '</td></tr>';
            }
        }
        echo '</tbody></table>';

        echo '<h2>Stock Adjustments &amp; Reconciliation (Latest 500)</h2>';
        echo '<table id="woopos-rep-stock" class="widefat striped" style="margin-bottom:8px;"><thead><tr><th>Time</th><th>Terminal</th><th>Product ID</th><th>Type</th><th>Delta</th><th>Reason</th><th>Actor</th></tr></thead><tbody>';
        if (empty($stock_movements)) {
            echo '<tr data-empty="1"><td colspan="7">No synced stock adjustments recorded yet.</td></tr>';
        } else {
            foreach ($stock_movements as $sm) {
                $sp = $sm->payload ? json_decode((string) $sm->payload, true) : [];
                $pid = isset($sp['wcProductId']) ? '#' . (int) $sp['wcProductId'] : '—';
                $mtype = (string) ($sp['movementType'] ?? '—');
                $delta = isset($sp['deltaQty']) ? (int) $sp['deltaQty'] : 0;
                $delta_lbl = $delta > 0 ? '+' . $delta : (string) $delta;
                $reason = (string) ($sp['reason'] ?? '—');
                echo '<tr><td>' . esc_html((string) $sm->created_at) . '</td><td>' . esc_html((string) $sm->terminal_id) . '</td><td>' . esc_html($pid) . '</td><td><code>' . esc_html($mtype) . '</code></td><td><strong>' . esc_html($delta_lbl) . '</strong></td><td>' . esc_html($reason) . '</td><td>' . esc_html(self::resolve_cashier_label((string) $sm->actor_id)) . '</td></tr>';
            }
        }
        echo '</tbody></table>';

        echo '<h2>POS Audit Trail (Latest 500)</h2>';
        echo '<table id="woopos-rep-audits" class="widefat striped" style="margin-bottom:8px;"><thead><tr><th>Time</th><th>Terminal</th><th>Actor</th><th>Action</th><th>Details</th></tr></thead><tbody>';
        if (empty($audits)) {
            echo '<tr data-empty="1"><td colspan="5">No synced audit events recorded yet.</td></tr>';
        } else {
            foreach ($audits as $a) {
                echo '<tr><td>' . esc_html((string) $a->created_at) . '</td><td>' . esc_html((string) $a->terminal_id) . '</td><td>' . esc_html(self::resolve_cashier_label((string) $a->actor_id)) . '</td><td><code>' . esc_html((string) $a->action) . '</code></td><td><code>' . esc_html(substr((string) ($a->payload ?? ''), 0, 180)) . '</code></td></tr>';
            }
        }
        echo '</tbody></table>';
        echo '<script>
        (function(){
          function initTable(id, placeholder) {
            var table = document.getElementById(id);
            if (!table || !table.tBodies.length) return;
            var tbody = table.tBodies[0];
            var allRows = Array.from(tbody.rows).filter(function(r){ return !r.dataset.empty; });
            var page = 1, pageSize = 10, query = "";

            var topBar = document.createElement("div");
            topBar.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:8px;margin:6px 0;flex-wrap:wrap;";
            var search = document.createElement("input");
            search.type = "search";
            search.placeholder = placeholder;
            search.style.cssText = "min-width:240px;padding:4px 8px;";
            var sizeWrap = document.createElement("label");
            sizeWrap.textContent = "Per page ";
            var sizeSel = document.createElement("select");
            [10, 15, 25, 50].forEach(function(n){
              var o = document.createElement("option");
              o.value = String(n); o.textContent = String(n);
              sizeSel.appendChild(o);
            });
            sizeWrap.appendChild(sizeSel);
            topBar.appendChild(search);
            topBar.appendChild(sizeWrap);
            table.parentNode.insertBefore(topBar, table);

            var navBar = document.createElement("div");
            navBar.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:8px;margin:4px 0 22px;flex-wrap:wrap;";
            var info = document.createElement("span");
            var btns = document.createElement("div");
            btns.style.cssText = "display:flex;gap:4px;align-items:center;flex-wrap:wrap;";
            navBar.appendChild(info);
            navBar.appendChild(btns);
            table.parentNode.insertBefore(navBar, table.nextSibling);

            var noMatchRow = document.createElement("tr");
            var td = document.createElement("td");
            td.colSpan = table.tHead && table.tHead.rows[0] ? table.tHead.rows[0].cells.length : 1;
            td.textContent = "No matching records.";
            noMatchRow.appendChild(td);

            function render() {
              var q = query.trim().toLowerCase();
              var filtered = q ? allRows.filter(function(r){ return r.textContent.toLowerCase().indexOf(q) !== -1; }) : allRows;
              var total = filtered.length;
              var totalPages = Math.max(1, Math.ceil(total / pageSize));
              if (page > totalPages) page = totalPages;
              if (page < 1) page = 1;

              allRows.forEach(function(r){ r.style.display = "none"; });
              if (noMatchRow.parentNode) noMatchRow.parentNode.removeChild(noMatchRow);

              if (allRows.length === 0) {
                info.textContent = "0 items";
                btns.innerHTML = "";
                return;
              }
              if (total === 0) {
                tbody.appendChild(noMatchRow);
              } else {
                var start = (page - 1) * pageSize;
                filtered.slice(start, start + pageSize).forEach(function(r){ r.style.display = ""; });
              }

              info.textContent = "Page " + page + " of " + totalPages + " (" + total + " items)";
              btns.innerHTML = "";
              function mkBtn(label, targetPage, disabled, active) {
                var b = document.createElement("button");
                b.type = "button";
                b.className = active ? "button button-primary button-small" : "button button-small";
                b.textContent = label;
                b.disabled = disabled;
                b.addEventListener("click", function(){ page = targetPage; render(); });
                return b;
              }
              btns.appendChild(mkBtn("Prev", page - 1, page <= 1, false));
              for (var p = 1; p <= totalPages; p++) {
                if (totalPages > 7 && p > 2 && p < totalPages - 1 && Math.abs(p - page) > 1) {
                  if (p === 3 || p === totalPages - 2) {
                    var dots = document.createElement("span");
                    dots.textContent = "…";
                    btns.appendChild(dots);
                  }
                  continue;
                }
                btns.appendChild(mkBtn(String(p), p, false, p === page));
              }
              btns.appendChild(mkBtn("Next", page + 1, page >= totalPages, false));
            }

            search.addEventListener("input", function(){ query = search.value; page = 1; render(); });
            sizeSel.addEventListener("change", function(){ pageSize = Number(sizeSel.value) || 10; page = 1; render(); });
            render();
          }
          initTable("woopos-rep-cashiers", "Search cashier...");
          initTable("woopos-rep-shifts", "Search shift ID, terminal, cashier...");
          initTable("woopos-rep-stock", "Search product, type, reason...");
          initTable("woopos-rep-audits", "Search actor, action, details...");
        })();
        </script></div>';
    }
}
