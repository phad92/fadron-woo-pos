<?php

if (!defined('ABSPATH')) {
    exit;
}

class WooPOS_Orders_Endpoint
{
    public static function register_routes(): void
    {
        register_rest_route('woopos/v1', '/orders', [
            'methods' => 'POST',
            'callback' => [self::class, 'create_order'],
            'permission_callback' => ['WooPOS_Auth', 'verify_request'],
        ]);

        register_rest_route('woopos/v1', '/orders/by-sale/(?P<sale_id>[a-zA-Z0-9-]+)', [
            'methods' => 'GET',
            'callback' => [self::class, 'get_by_sale_id'],
            'permission_callback' => ['WooPOS_Auth', 'verify_request'],
        ]);

        register_rest_route('woopos/v1', '/orders/history', [
            'methods' => 'GET',
            'callback' => [self::class, 'get_order_history'],
            'permission_callback' => ['WooPOS_Auth', 'verify_request'],
        ]);
    }

    public static function get_order_history(WP_REST_Request $request): WP_REST_Response
    {
        $terminal_id = sanitize_text_field((string) $request->get_param('terminal_id'));
        $page = max(1, (int) ($request->get_param('page') ?: 1));
        $per_page = 50;

        $meta_query = [
            [
                'key' => '_woopos_sale_id',
                'compare' => 'EXISTS',
            ],
        ];
        if ($terminal_id !== '') {
            $meta_query[] = [
                'key' => '_woopos_terminal_id',
                'value' => $terminal_id,
                'compare' => '=',
            ];
        }

        $orders = wc_get_orders([
            'limit' => $per_page + 1,
            'page' => $page,
            'orderby' => 'ID',
            'order' => 'ASC',
            'status' => ['completed', 'processing', 'refunded'],
            'meta_query' => $meta_query,
        ]);

        $has_more = count($orders) > $per_page;
        if ($has_more) {
            array_pop($orders);
        }

        $result = [];
        foreach ($orders as $order) {
            if (!($order instanceof WC_Order)) {
                continue;
            }
            $sale_id = (string) $order->get_meta('_woopos_sale_id');
            if ($sale_id === '') {
                continue;
            }
            $receipt_no = (string) $order->get_meta('_woopos_receipt_no');
            $receipt_seq = 0;
            if (preg_match('/(\d+)$/', $receipt_no, $m)) {
                $receipt_seq = (int) $m[1];
            }

            $items = [];
            $subtotal_minor = 0;
            $net_minor = 0;
            $nhil_minor = 0;
            $getfund_minor = 0;
            $vat_minor = 0;

            foreach ($order->get_items('line_item') as $item) {
                if (!($item instanceof WC_Order_Item_Product)) {
                    continue;
                }
                $qty = max(1, (int) $item->get_quantity());
                $item_sub = (int) round((float) $item->get_subtotal() * 100);
                $item_net = (int) round((float) $item->get_total() * 100);
                $item_disc = max(0, $item_sub - $item_net);
                $taxes = $item->get_taxes();
                $total_taxes = is_array($taxes['total'] ?? null) ? $taxes['total'] : [];
                $i_nhil = (int) round((float) ($total_taxes[1] ?? 0) * 100);
                $i_getfund = (int) round((float) ($total_taxes[2] ?? 0) * 100);
                $i_vat = (int) round((float) ($total_taxes[3] ?? 0) * 100);
                $i_tax = $i_nhil + $i_getfund + $i_vat;
                if ($i_tax === 0) {
                    $i_tax = (int) round((float) $item->get_total_tax() * 100);
                    $i_vat = $i_tax;
                }
                $i_line_total = $item_net + $i_tax;
                $unit_price_minor = (int) round($item_sub / $qty);

                $subtotal_minor += $item_sub;
                $net_minor += $item_net;
                $nhil_minor += $i_nhil;
                $getfund_minor += $i_getfund;
                $vat_minor += $i_vat;

                $product = $item->get_product();
                $items[] = [
                    'wcProductId' => (int) $item->get_product_id(),
                    'variationId' => (int) $item->get_variation_id(),
                    'sku' => $product ? (string) $product->get_sku() : '',
                    'name' => (string) $item->get_name(),
                    'quantity' => $qty,
                    'unitPriceMinor' => $unit_price_minor,
                    'subtotalMinor' => $item_sub,
                    'discountMinor' => $item_disc,
                    'netMinor' => $item_net,
                    'nhilMinor' => $i_nhil,
                    'getfundMinor' => $i_getfund,
                    'vatMinor' => $i_vat,
                    'lineTotalMinor' => $i_line_total,
                ];
            }

            $total_minor = (int) round((float) $order->get_total() * 100);
            $discount_minor = max(0, $subtotal_minor - $net_minor);
            $sdc_id = (string) $order->get_meta('_woopos_fiscal_sdc_id');

            $result[] = [
                'saleId' => $sale_id,
                'wcOrderId' => (int) $order->get_id(),
                'receiptNumber' => $receipt_no !== '' ? $receipt_no : ('POS-' . str_pad((string) $order->get_id(), 6, '0', STR_PAD_LEFT)),
                'receiptSeq' => $receipt_seq > 0 ? $receipt_seq : (int) $order->get_id(),
                'terminalId' => (string) ($order->get_meta('_woopos_terminal_id') ?: $terminal_id),
                'cashierId' => (string) ($order->get_meta('_woopos_cashier_id') ?: 'wc-sync'),
                'paymentMethod' => (string) ($order->get_meta('_woopos_payment_method') ?: 'CASH'),
                'paymentProvider' => (string) $order->get_meta('_woopos_payment_provider'),
                'paymentReference' => (string) $order->get_meta('_woopos_payment_reference'),
                'fiscalSdcId' => $sdc_id !== '' ? $sdc_id : null,
                'fiscalStatus' => $sdc_id !== '' ? 'SIGNED' : 'PENDING',
                'buyerName' => (string) $order->get_billing_first_name(),
                'buyerTin' => (string) $order->get_meta('_woopos_buyer_tin'),
                'subtotalMinor' => $subtotal_minor,
                'discountMinor' => $discount_minor,
                'netMinor' => $net_minor,
                'nhilMinor' => $nhil_minor,
                'getfundMinor' => $getfund_minor,
                'vatMinor' => $vat_minor,
                'totalMinor' => $total_minor,
                'createdAt' => $order->get_date_created()?->date('c') ?? gmdate('c'),
                'items' => $items,
            ];
        }

        return new WP_REST_Response([
            'orders' => $result,
            'page' => $page,
            'hasMore' => $has_more,
        ], 200);
    }

    public static function get_by_sale_id(WP_REST_Request $request): WP_REST_Response|WP_Error
    {
        $sale_id = sanitize_text_field((string) $request->get_param('sale_id'));
        $order_id = self::find_existing_order_id($sale_id);

        if (!$order_id) {
            return new WP_Error('woopos_order_not_found', 'No order found for saleId.', ['status' => 404]);
        }

        $order = wc_get_order($order_id);
        return new WP_REST_Response([
            'saleId' => $sale_id,
            'wcOrderId' => $order_id,
            'wcTotalMinor' => $order ? (int) round((float) $order->get_total() * 100) : 0,
        ], 200);
    }

    public static function create_order(WP_REST_Request $request): WP_REST_Response|WP_Error
    {
        global $wpdb;
        $data = $request->get_json_params();

        if (!is_array($data) || empty($data['saleId']) || empty($data['items']) || !is_array($data['items'])) {
            return new WP_Error('woopos_bad_request', 'Invalid order payload.', ['status' => 400]);
        }

        $sale_id = sanitize_text_field((string) $data['saleId']);
        $lock_name = 'woopos_sale_' . md5($sale_id);
        $acquired = (int) $wpdb->get_var($wpdb->prepare('SELECT GET_LOCK(%s, 5)', $lock_name));

        if ($acquired !== 1) {
            return new WP_Error('woopos_lock_timeout', 'Could not acquire sale lock.', ['status' => 503]);
        }

        try {
            $existing_id = self::find_existing_order_id($sale_id);
            if ($existing_id) {
                $existing = wc_get_order($existing_id);
                return new WP_REST_Response([
                    'saleId' => $sale_id,
                    'wcOrderId' => $existing_id,
                    'alreadyExisted' => true,
                    'wcTotalMinor' => $existing ? (int) round((float) $existing->get_total() * 100) : 0,
                    'conflicts' => [],
                ], 200);
            }

            $resolved_items = [];
            $prices_include_tax = wc_prices_include_tax();
            $computed_net_minor = 0;
            $computed_nhil_minor = 0;
            $computed_getfund_minor = 0;
            $computed_vat_minor = 0;
            $computed_total_minor = 0;

            foreach ($data['items'] as $idx => $item) {
                if (!is_array($item)) {
                    return new WP_Error('woopos_bad_item', "Item {$idx} must be an object.", ['status' => 422]);
                }
                $qty = $item['quantity'] ?? null;
                if (!is_int($qty) || $qty <= 0) {
                    return new WP_Error('woopos_invalid_quantity', "Item {$idx} quantity must be a positive integer.", ['status' => 422]);
                }
                $discount_minor = $item['discountMinor'] ?? 0;
                if (!is_int($discount_minor) || $discount_minor < 0) {
                    return new WP_Error('woopos_invalid_discount', "Item {$idx} discountMinor must be a non-negative integer.", ['status' => 422]);
                }

                $product_id = !empty($item['variationId']) ? (int) $item['variationId'] : (int) ($item['wcProductId'] ?? 0);
                $product = wc_get_product($product_id);
                if (!$product || $product->get_status() !== 'publish') {
                    return new WP_Error('woopos_product_missing', "Product {$product_id} not found or not sellable.", ['status' => 422]);
                }

                $auth_unit_minor = (int) round((float) $product->get_price() * 100);
                $submitted_unit_minor = $item['unitPriceMinor'] ?? null;
                if (!is_int($submitted_unit_minor) || $submitted_unit_minor !== $auth_unit_minor) {
                    return new WP_Error(
                        'woopos_price_mismatch',
                        "Item {$idx} unitPriceMinor ({$submitted_unit_minor}) does not match WooCommerce price ({$auth_unit_minor}).",
                        ['status' => 422],
                    );
                }

                $subtotal_minor = $auth_unit_minor * $qty;
                if ($discount_minor > $subtotal_minor) {
                    return new WP_Error('woopos_invalid_discount', "Item {$idx} discountMinor exceeds subtotalMinor.", ['status' => 422]);
                }

                $tax_base = $subtotal_minor - $discount_minor;
                $tax_class = (string) ($product->get_tax_class() ?: 'standard');
                if ($tax_class === 'exempt' || $tax_class === 'zero-rate' || $tax_base === 0) {
                    $line_net = $tax_base;
                    $line_nhil = 0;
                    $line_getfund = 0;
                    $line_vat = 0;
                    $line_total = $tax_base;
                } elseif ($prices_include_tax) {
                    $approx_net = (int) round($tax_base / 1.2);
                    $line_nhil = (int) round($approx_net * 0.025);
                    $line_getfund = (int) round($approx_net * 0.025);
                    $line_vat = (int) round($approx_net * 0.15);
                    $line_net = $tax_base - $line_nhil - $line_getfund - $line_vat;
                    $line_total = $tax_base;
                } else {
                    $line_net = $tax_base;
                    $line_nhil = (int) round($line_net * 0.025);
                    $line_getfund = (int) round($line_net * 0.025);
                    $line_vat = (int) round($line_net * 0.15);
                    $line_total = $line_net + $line_nhil + $line_getfund + $line_vat;
                }

                $submitted_line_total = $item['lineTotalMinor'] ?? null;
                if (!is_int($submitted_line_total) || $submitted_line_total !== $line_total) {
                    return new WP_Error(
                        'woopos_line_total_mismatch',
                        "Item {$idx} lineTotalMinor ({$submitted_line_total}) does not match server calculation ({$line_total}).",
                        ['status' => 422],
                    );
                }

                $computed_net_minor += $line_net;
                $computed_nhil_minor += $line_nhil;
                $computed_getfund_minor += $line_getfund;
                $computed_vat_minor += $line_vat;
                $computed_total_minor += $line_total;

                $resolved_items[] = [
                    'product' => $product,
                    'qty' => $qty,
                    'subtotal_minor' => $subtotal_minor,
                    'net_minor' => $line_net,
                    'nhil_minor' => $line_nhil,
                    'getfund_minor' => $line_getfund,
                    'vat_minor' => $line_vat,
                ];
            }

            $submitted_total_minor = $data['totalMinor'] ?? null;
            if (!is_int($submitted_total_minor) || $submitted_total_minor !== $computed_total_minor) {
                return new WP_Error(
                    'woopos_order_total_mismatch',
                    "Submitted totalMinor ({$submitted_total_minor}) does not match server calculation ({$computed_total_minor}).",
                    ['status' => 422],
                );
            }

            $order = wc_create_order(['status' => 'pending']);
            $order->set_created_via('woopos');
            if (!empty($data['completedAt'])) {
                $completed_ts = strtotime((string) $data['completedAt']);
                if ($completed_ts !== false) {
                    $order->set_date_created($completed_ts);
                }
            }
            $order->set_customer_id(0);
            $order->set_billing_email('');
            $order->set_currency(sanitize_text_field((string) ($data['currency'] ?? 'GHS')));

            $payment_method = strtoupper(sanitize_text_field((string) ($data['paymentMethod'] ?? 'CASH')));
            if ($payment_method === 'MOMO') {
                $order->set_payment_method('momo');
                $order->set_payment_method_title('Mobile Money (In-Store POS)');
            } else {
                $order->set_payment_method('cod');
                $order->set_payment_method_title('Cash (In-Store POS)');
            }

            $cashier_id = sanitize_text_field((string) ($data['cashierId'] ?? ''));
            $cashier_name = sanitize_text_field((string) ($data['cashierName'] ?? ''));
            if ($cashier_name === '' && $cashier_id !== '') {
                $cashier_user = null;
                if (is_numeric($cashier_id)) {
                    $u = get_userdata((int) $cashier_id);
                    if ($u instanceof WP_User) {
                        $cashier_user = $u;
                    }
                } else {
                    $matched = get_users([
                        'meta_key' => '_woopos_local_id',
                        'meta_value' => $cashier_id,
                        'number' => 1,
                    ]);
                    if (!empty($matched) && $matched[0] instanceof WP_User) {
                        $cashier_user = $matched[0];
                    }
                }
                if ($cashier_user instanceof WP_User) {
                    $cashier_name = trim($cashier_user->first_name . ' ' . $cashier_user->last_name) ?: $cashier_user->display_name;
                }
            }

            // Populate WooCommerce Order Attribution so the Orders "Origin" column shows POS instead of Unknown.
            $order->update_meta_data('_wc_order_attribution_source_type', 'utm');
            $order->update_meta_data('_wc_order_attribution_utm_source', 'WooPOS');

            $order->update_meta_data('_woopos_sale_id', $sale_id);
            $order->update_meta_data('_woopos_receipt_no', sanitize_text_field((string) ($data['receiptNumber'] ?? '')));
            $order->update_meta_data('_woopos_terminal_id', sanitize_text_field((string) ($data['terminalId'] ?? '')));
            $order->update_meta_data('_woopos_cashier_id', $cashier_id);
            if ($cashier_name !== '') {
                $order->update_meta_data('_woopos_cashier_name', sanitize_text_field($cashier_name));
            }
            $order->update_meta_data('_woopos_payment_method', $payment_method);
            if (!empty($data['paymentProvider'])) {
                $order->update_meta_data('_woopos_payment_provider', sanitize_text_field((string) $data['paymentProvider']));
            }
            if (!empty($data['paymentReference'])) {
                $order->update_meta_data('_woopos_payment_reference', sanitize_text_field((string) $data['paymentReference']));
            }
            if (!empty($data['fiscalSdcId'])) {
                $order->update_meta_data('_woopos_fiscal_sdc_id', sanitize_text_field((string) $data['fiscalSdcId']));
            }
            if (!empty($data['buyerName'])) {
                $order->set_billing_first_name(sanitize_text_field((string) $data['buyerName']));
            }
            if (!empty($data['buyerTin'])) {
                $order->update_meta_data('_woopos_buyer_tin', sanitize_text_field((string) $data['buyerTin']));
            }

            $total_nhil_minor = 0;
            $total_getfund_minor = 0;
            $total_vat_minor = 0;

            foreach ($resolved_items as $entry) {
                $product = $entry['product'];
                $qty = $entry['qty'];
                $net_major = $entry['net_minor'] / 100;
                $subtotal_major = $entry['subtotal_minor'] / 100;

                $nhil_minor = $entry['nhil_minor'];
                $getfund_minor = $entry['getfund_minor'];
                $vat_minor = $entry['vat_minor'];

                $total_nhil_minor += $nhil_minor;
                $total_getfund_minor += $getfund_minor;
                $total_vat_minor += $vat_minor;

                $line_tax_major = ($nhil_minor + $getfund_minor + $vat_minor) / 100;

                $item_id = $order->add_product($product, $qty, [
                    'subtotal' => $subtotal_major,
                    'total' => $net_major,
                ]);
                $order_item = $order->get_item($item_id);
                if ($order_item instanceof WC_Order_Item_Product && $line_tax_major > 0) {
                    $order_item->set_subtotal_tax($line_tax_major);
                    $order_item->set_total_tax($line_tax_major);
                    $order_item->set_taxes([
                        'subtotal' => [1 => $nhil_minor / 100, 2 => $getfund_minor / 100, 3 => $vat_minor / 100],
                        'total' => [1 => $nhil_minor / 100, 2 => $getfund_minor / 100, 3 => $vat_minor / 100],
                    ]);
                    $order_item->save();
                }
            }

            $tax_lines = [
                ['rate_id' => 1, 'code' => 'GH-NHIL-2.5', 'label' => 'NHIL (2.5%)', 'minor' => $total_nhil_minor],
                ['rate_id' => 2, 'code' => 'GH-GETFUND-2.5', 'label' => 'GETFund (2.5%)', 'minor' => $total_getfund_minor],
                ['rate_id' => 3, 'code' => 'GH-VAT-15', 'label' => 'VAT (15%)', 'minor' => $total_vat_minor],
            ];
            foreach ($tax_lines as $tax_line) {
                if ($tax_line['minor'] <= 0) {
                    continue;
                }
                $tax_item = new WC_Order_Item_Tax();
                $tax_item->set_rate_id($tax_line['rate_id']);
                $tax_item->set_rate_code($tax_line['code']);
                $tax_item->set_label($tax_line['label']);
                $tax_item->set_tax_total($tax_line['minor'] / 100);
                $tax_item->set_shipping_tax_total(0);
                $order->add_item($tax_item);
            }

            $order->calculate_totals(false);
            $total_tax_major = ($total_nhil_minor + $total_getfund_minor + $total_vat_minor) / 100;
            if ($total_tax_major > 0 && (float) $order->get_cart_tax() === 0.0) {
                $order->set_cart_tax($total_tax_major);
                $order->set_total(round((float) $order->get_total() + $total_tax_major, wc_get_price_decimals()));
            }
            $order->set_status('completed', 'Completed via WooPOS');
            $order_id = $order->save();

            $wpdb->insert(
                $wpdb->prefix . 'woopos_sale_locks',
                ['sale_id' => $sale_id, 'wc_order_id' => $order_id],
                ['%s', '%d']
            );

            $conflicts = self::detect_conflicts($order, $sale_id, (int) ($data['totalMinor'] ?? 0));

            return new WP_REST_Response([
                'saleId' => $sale_id,
                'wcOrderId' => $order_id,
                'alreadyExisted' => false,
                'wcTotalMinor' => (int) round((float) $order->get_total() * 100),
                'conflicts' => $conflicts,
            ], 201);
        } finally {
            $wpdb->query($wpdb->prepare('SELECT RELEASE_LOCK(%s)', $lock_name));
        }
    }

    private static function find_existing_order_id(string $sale_id): int
    {
        global $wpdb;
        $locked_id = $wpdb->get_var(
            $wpdb->prepare("SELECT wc_order_id FROM {$wpdb->prefix}woopos_sale_locks WHERE sale_id = %s", $sale_id)
        );
        if ($locked_id) {
            return (int) $locked_id;
        }

        $orders = wc_get_orders([
            'meta_key' => '_woopos_sale_id',
            'meta_value' => $sale_id,
            'limit' => 1,
            'return' => 'ids',
        ]);

        return !empty($orders) ? (int) $orders[0] : 0;
    }

    private static function detect_conflicts(WC_Order $order, string $sale_id, int $pos_total_minor): array
    {
        global $wpdb;
        $conflicts = [];
        $table = $wpdb->prefix . 'woopos_conflicts';

        $wc_total_minor = (int) round((float) $order->get_total() * 100);
        if ($pos_total_minor > 0 && abs($wc_total_minor - $pos_total_minor) > 1) {
            $wpdb->insert($table, [
                'sale_id' => $sale_id,
                'wc_order_id' => $order->get_id(),
                'conflict_type' => 'TOTAL_MISMATCH',
                'expected_value' => (string) $pos_total_minor,
                'observed_value' => (string) $wc_total_minor,
            ]);
            $conflicts[] = ['type' => 'TOTAL_MISMATCH', 'detail' => "POS={$pos_total_minor} vs WC={$wc_total_minor}"];
        }

        foreach ($order->get_items() as $item) {
            if (!$item instanceof WC_Order_Item_Product) {
                continue;
            }
            $product = $item->get_product();
            if ($product && $product->managing_stock() && (int) $product->get_stock_quantity() < 0) {
                $qty = (int) $product->get_stock_quantity();
                $wpdb->insert($table, [
                    'sale_id' => $sale_id,
                    'wc_order_id' => $order->get_id(),
                    'conflict_type' => 'OVERSELL',
                    'expected_value' => '0',
                    'observed_value' => (string) $qty,
                ]);
                $conflicts[] = ['type' => 'OVERSELL', 'detail' => "Product {$product->get_id()} stock={$qty}"];
            }
        }

        return $conflicts;
    }
}
