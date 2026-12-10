<?php

if (!defined('ABSPATH')) {
    exit;
}

class WooPOS_Sync_Endpoints
{
    public static function register_routes(): void
    {
        register_rest_route('woopos/v1', '/bootstrap', [
            'methods' => 'GET',
            'callback' => [self::class, 'bootstrap'],
            'permission_callback' => ['WooPOS_Auth', 'verify_request'],
        ]);

        register_rest_route('woopos/v1', '/cashiers', [
            'methods' => 'GET',
            'callback' => [self::class, 'cashiers'],
            'permission_callback' => ['WooPOS_Auth', 'verify_request'],
        ]);

        register_rest_route('woopos/v1', '/cashiers', [
            'methods' => 'POST',
            'callback' => [self::class, 'sync_cashier'],
            'permission_callback' => ['WooPOS_Auth', 'verify_request'],
        ]);

        register_rest_route('woopos/v1', '/products/changes', [
            'methods' => 'GET',
            'callback' => [self::class, 'product_changes'],
            'permission_callback' => ['WooPOS_Auth', 'verify_request'],
        ]);

        register_rest_route('woopos/v1', '/refunds/changes', [
            'methods' => 'GET',
            'callback' => [self::class, 'refund_changes'],
            'permission_callback' => ['WooPOS_Auth', 'verify_request'],
        ]);

        register_rest_route('woopos/v1', '/shifts', [
            'methods' => 'POST',
            'callback' => [self::class, 'sync_shift'],
            'permission_callback' => ['WooPOS_Auth', 'verify_request'],
        ]);

        register_rest_route('woopos/v1', '/audit', [
            'methods' => 'POST',
            'callback' => [self::class, 'sync_audit'],
            'permission_callback' => ['WooPOS_Auth', 'verify_request'],
        ]);

        register_rest_route('woopos/v1', '/stock-adjust', [
            'methods' => 'POST',
            'callback' => [self::class, 'sync_stock_adjustment'],
            'permission_callback' => ['WooPOS_Auth', 'verify_request'],
        ]);
    }

    public static function bootstrap(WP_REST_Request $request): WP_REST_Response
    {
        $page = max(1, (int) ($request->get_param('page') ?: 1));
        $result = self::query_products('1970-01-01T00:00:00Z', $page);
        return new WP_REST_Response([
            'currency' => get_woocommerce_currency(),
            'pricesIncludeTax' => wc_prices_include_tax(),
            'serverTime' => gmdate('c'),
            'cashiers' => $page === 1 ? self::query_cashiers() : [],
            'products' => $result['products'],
            'nextCursor' => gmdate('c'),
            'hasMore' => $result['hasMore'],
            'nextPage' => $page + 1,
        ], 200);
    }

    public static function cashiers(): WP_REST_Response
    {
        return new WP_REST_Response([
            'cashiers' => self::query_cashiers(),
            'serverTime' => gmdate('c'),
        ], 200);
    }

    public static function sync_cashier(WP_REST_Request $request): WP_REST_Response|WP_Error
    {
        $data = $request->get_json_params();
        if (!is_array($data) || empty($data['id'])) {
            return new WP_Error('woopos_bad_request', 'Missing cashier id.', ['status' => 400]);
        }

        $local_id = sanitize_text_field((string) $data['id']);
        $surname = sanitize_text_field((string) ($data['surname'] ?? ''));
        $othernames = sanitize_text_field((string) ($data['othernames'] ?? ''));
        $phone = sanitize_text_field((string) ($data['phone'] ?? ''));
        $role = ($data['role'] ?? '') === 'supervisor' ? 'supervisor' : 'cashier';
        $status = ($data['status'] ?? '') === 'revoked' ? 'revoked' : 'active';
        $pin = isset($data['pin']) ? trim((string) $data['pin']) : '';

        $user_id = 0;
        if (is_numeric($local_id) && get_userdata((int) $local_id)) {
            $user_id = (int) $local_id;
        } else {
            $matched = get_users([
                'meta_key' => '_woopos_local_id',
                'meta_value' => $local_id,
                'number' => 1,
                'fields' => 'ID',
            ]);
            if (!empty($matched)) {
                $user_id = (int) $matched[0];
            }
        }

        $display = trim($othernames . ' ' . $surname) ?: sanitize_text_field((string) ($data['name'] ?? $local_id));

        if ($user_id <= 0) {
            $login_base = sanitize_user(strtolower(str_replace(' ', '.', $display)), true) ?: 'cashier';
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
                'display_name' => $display,
                'role' => 'subscriber',
            ]);
            if (is_wp_error($created)) {
                return $created;
            }
            $user_id = (int) $created;
            update_user_meta($user_id, '_woopos_local_id', $local_id);
        } else {
            if ($surname !== '') {
                update_user_meta($user_id, 'last_name', $surname);
            }
            if ($othernames !== '') {
                update_user_meta($user_id, 'first_name', $othernames);
            }
            if ($display !== '') {
                wp_update_user(['ID' => $user_id, 'display_name' => $display]);
            }
        }

        update_user_meta($user_id, '_woopos_role', $role);
        update_user_meta($user_id, '_woopos_status', $status);
        if ($phone !== '') {
            update_user_meta($user_id, '_woopos_phone', $phone);
        }

        if ($pin !== '' && preg_match('/^\d{4,8}$/', $pin)) {
            $secret = (string) get_option('woopos_connector_hmac_secret', '');
            $salt = 'hmac-sha256:' . bin2hex(random_bytes(16));
            $verifier = hash_hmac('sha256', $pin . ':' . $secret, $salt);
            update_user_meta($user_id, '_woopos_offline_salt', $salt);
            update_user_meta($user_id, '_woopos_offline_verifier', $verifier);
        } elseif (!get_user_meta($user_id, '_woopos_offline_verifier', true)) {
            // Ensure query_cashiers includes status-only updates if verifier exists, or placeholder if absent.
            update_user_meta($user_id, '_woopos_offline_salt', '');
            update_user_meta($user_id, '_woopos_offline_verifier', '');
        }

        return new WP_REST_Response(['ok' => true, 'wpUserId' => (string) $user_id, 'id' => $local_id], 200);
    }

    public static function product_changes(WP_REST_Request $request): WP_REST_Response
    {
        $cursor = sanitize_text_field((string) ($request->get_param('cursor') ?: '1970-01-01T00:00:00Z'));
        $page = max(1, (int) ($request->get_param('page') ?: 1));
        $result = self::query_products($cursor, $page);
        return new WP_REST_Response([
            'products' => $result['products'],
            'nextCursor' => gmdate('c'),
            'hasMore' => $result['hasMore'],
            'nextPage' => $page + 1,
        ], 200);
    }

    public static function refund_changes(WP_REST_Request $request): WP_REST_Response
    {
        $cursor = sanitize_text_field((string) ($request->get_param('cursor') ?: '1970-01-01T00:00:00Z'));
        $refunds = wc_get_orders([
            'type' => 'shop_order_refund',
            'date_created' => '>' . strtotime($cursor),
            'limit' => 50,
        ]);

        $items = [];
        foreach ($refunds as $refund) {
            $parent = wc_get_order($refund->get_parent_id());
            if (!$parent || !$parent->get_meta('_woopos_sale_id')) {
                continue;
            }
            $items[] = [
                'wcRefundId' => $refund->get_id(),
                'wcOrderId' => $parent->get_id(),
                'saleId' => (string) $parent->get_meta('_woopos_sale_id'),
                'receiptNumber' => (string) $parent->get_meta('_woopos_receipt_no'),
                'amountMinor' => (int) round(abs((float) $refund->get_total()) * 100),
                'reason' => $refund->get_reason(),
                'createdAt' => $refund->get_date_created()?->date('c') ?? gmdate('c'),
            ];
        }

        return new WP_REST_Response(['refunds' => $items, 'nextCursor' => gmdate('c')], 200);
    }

    public static function sync_shift(WP_REST_Request $request): WP_REST_Response|WP_Error
    {
        global $wpdb;
        $data = $request->get_json_params();
        if (!is_array($data) || empty($data['id'])) {
            return new WP_Error('woopos_bad_request', 'Missing shift id.', ['status' => 400]);
        }

        $wpdb->replace($wpdb->prefix . 'woopos_shifts', [
            'id' => sanitize_text_field((string) $data['id']),
            'terminal_id' => sanitize_text_field((string) ($data['terminalId'] ?? '')),
            'cashier_id' => sanitize_text_field((string) ($data['cashierId'] ?? '')),
            'opening_float_minor' => (int) ($data['openingFloatMinor'] ?? 0),
            'cash_paid_out_minor' => (int) ($data['cashPaidOutMinor'] ?? 0),
            'closing_cash_minor' => isset($data['closingCashMinor']) ? (int) $data['closingCashMinor'] : null,
            'opened_at' => sanitize_text_field((string) ($data['openedAt'] ?? current_time('mysql', true))),
            'closed_at' => !empty($data['closedAt']) ? sanitize_text_field((string) $data['closedAt']) : null,
        ]);

        return new WP_REST_Response(['ok' => true], 200);
    }

    public static function sync_audit(WP_REST_Request $request): WP_REST_Response|WP_Error
    {
        global $wpdb;
        $data = $request->get_json_params();
        if (!is_array($data) || empty($data['id'])) {
            return new WP_Error('woopos_bad_request', 'Missing audit id.', ['status' => 400]);
        }

        $wpdb->replace($wpdb->prefix . 'woopos_audit_logs', [
            'id' => sanitize_text_field((string) $data['id']),
            'terminal_id' => sanitize_text_field((string) ($data['terminalId'] ?? '')),
            'actor_id' => sanitize_text_field((string) ($data['actorId'] ?? '')),
            'action' => sanitize_text_field((string) ($data['action'] ?? '')),
            'payload' => wp_json_encode($data['payload'] ?? null),
            'created_at' => sanitize_text_field((string) ($data['createdAt'] ?? current_time('mysql', true))),
        ]);

        return new WP_REST_Response(['ok' => true], 200);
    }

    public static function sync_stock_adjustment(WP_REST_Request $request): WP_REST_Response|WP_Error
    {
        global $wpdb;
        $data = $request->get_json_params();
        if (!is_array($data) || empty($data['id']) || empty($data['wcProductId'])) {
            return new WP_Error('woopos_bad_request', 'Missing movement id or wcProductId.', ['status' => 400]);
        }

        $movement_id = sanitize_text_field((string) $data['id']);
        $audit_table = $wpdb->prefix . 'woopos_audit_logs';
        $already = $wpdb->get_var($wpdb->prepare("SELECT id FROM {$audit_table} WHERE id = %s", 'stk_' . $movement_id));
        if ($already) {
            return new WP_REST_Response(['ok' => true, 'alreadyApplied' => true], 200);
        }

        $wc_product_id = (int) $data['wcProductId'];
        $variation_id = (int) ($data['variationId'] ?? 0);
        $delta_qty = (int) ($data['deltaQty'] ?? 0);
        $target_id = $variation_id > 0 ? $variation_id : $wc_product_id;
        $product = wc_get_product($target_id);
        if (!$product) {
            return new WP_Error('woopos_product_not_found', "Product {$target_id} not found.", ['status' => 404]);
        }

        if ($delta_qty !== 0 && $product->managing_stock()) {
            wc_update_product_stock($product, abs($delta_qty), $delta_qty > 0 ? 'increase' : 'decrease');
        }

        $wpdb->replace($audit_table, [
            'id' => 'stk_' . $movement_id,
            'terminal_id' => sanitize_text_field((string) ($data['terminalId'] ?? '')),
            'actor_id' => sanitize_text_field((string) ($data['actorId'] ?? '')),
            'action' => 'STOCK_MOVEMENT_APPLIED',
            'payload' => wp_json_encode([
                'wcProductId' => $wc_product_id,
                'variationId' => $variation_id,
                'movementType' => sanitize_text_field((string) ($data['movementType'] ?? '')),
                'deltaQty' => $delta_qty,
                'reason' => sanitize_text_field((string) ($data['reason'] ?? '')),
            ]),
            'created_at' => sanitize_text_field((string) ($data['createdAt'] ?? current_time('mysql', true))),
        ]);

        return new WP_REST_Response(['ok' => true, 'alreadyApplied' => false, 'stockQuantity' => $product->get_stock_quantity()], 200);
    }

    private static function query_cashiers(): array
    {
        $users = get_users([
            'meta_key' => '_woopos_offline_verifier',
            'meta_compare' => 'EXISTS',
        ]);

        $out = [];
        foreach ($users as $user) {
            $role = (string) ($user->get('_woopos_role') ?: 'cashier');
            $status = (string) ($user->get('_woopos_status') ?: 'active');
            $surname = (string) ($user->last_name ?: '');
            $othernames = (string) ($user->first_name ?: '');
            $full_name = trim($othernames . ' ' . $surname) ?: $user->display_name;
            $phone = (string) (get_user_meta($user->ID, '_woopos_phone', true) ?: get_user_meta($user->ID, 'billing_phone', true));
            $local_id = (string) get_user_meta($user->ID, '_woopos_local_id', true);
            $out[] = [
                'id' => $local_id !== '' ? $local_id : (string) $user->ID,
                'name' => $full_name,
                'surname' => $surname,
                'othernames' => $othernames,
                'phone' => $phone,
                'role' => $role === 'supervisor' ? 'supervisor' : 'cashier',
                'status' => $status === 'revoked' ? 'revoked' : 'active',
                'offlineVerifier' => (string) $user->get('_woopos_offline_verifier'),
                'salt' => (string) $user->get('_woopos_offline_salt'),
                'expiresAt' => gmdate('c', time() + 48 * 3600),
            ];
        }

        return $out;
    }

    private static function query_products(string $cursor, int $page = 1, int $per_page = 100): array
    {
        $products = wc_get_products([
            'limit' => $per_page,
            'page' => $page,
            'date_modified' => '>' . strtotime($cursor),
            'status' => ['publish', 'draft', 'pending', 'private', 'trash'],
        ]);

        $out = [];
        foreach ($products as $product) {
            if ($product->is_type('variable')) {
                foreach ($product->get_children() as $variation_id) {
                    $variation = wc_get_product($variation_id);
                    if (!$variation) {
                        continue;
                    }
                    $out[] = self::format_product_dto($variation, $product->get_id(), $variation->get_id());
                }
                continue;
            }

            $out[] = self::format_product_dto($product, $product->get_id(), 0);
        }

        return [
            'products' => $out,
            'hasMore' => count($products) === $per_page,
        ];
    }

    private static function format_product_dto(WC_Product $product, int $wc_product_id, int $variation_id): array
    {
        $image_id = (int) $product->get_image_id();
        if (!$image_id && $variation_id > 0) {
            $parent = wc_get_product($wc_product_id);
            if ($parent) {
                $image_id = (int) $parent->get_image_id();
            }
        }
        $image_url = $image_id ? wp_get_attachment_image_url($image_id, 'woocommerce_thumbnail') : null;

        $barcode = (string) $product->get_meta('_woopos_barcode');
        if ($barcode === '' && method_exists($product, 'get_global_unique_id')) {
            $barcode = (string) $product->get_global_unique_id();
        }

        $category_name = '';
        $term_ids = wc_get_product_term_ids($wc_product_id, 'product_cat');
        if (!empty($term_ids)) {
            $term = get_term((int) $term_ids[0], 'product_cat');
            if ($term && !is_wp_error($term)) {
                $category_name = (string) $term->name;
            }
        }

        return [
            'wcProductId' => $wc_product_id,
            'variationId' => $variation_id,
            'sku' => $product->get_sku(),
            'barcode' => $barcode,
            'name' => $product->get_name(),
            'category' => $category_name,
            'imageUrl' => $image_url ?: null,
            'priceMinor' => (int) round((float) $product->get_price() * 100),
            'taxClass' => $product->get_tax_class() ?: 'standard',
            'manageStock' => $product->managing_stock(),
            'stockQuantity' => $product->get_stock_quantity(),
            'status' => $product->get_status(),
            'updatedAt' => $product->get_date_modified()?->date('c') ?? gmdate('c'),
        ];
    }
}
