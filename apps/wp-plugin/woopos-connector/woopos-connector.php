<?php
/**
 * Plugin Name: WooPOS Connector
 * Description: Idempotent REST connector, HPOS sync feed, email/marketing suppression, and admin tools for WooPOS.
 * Version: 0.1.0
 * Requires at least: 6.4
 * Requires PHP: 8.1
 * WC requires at least: 8.5
 */

if (!defined('ABSPATH')) {
    exit;
}

define('WOOPOS_CONNECTOR_VERSION', '0.1.0');
define('WOOPOS_CONNECTOR_PATH', plugin_dir_path(__FILE__));

require_once WOOPOS_CONNECTOR_PATH . 'includes/class-activator.php';
require_once WOOPOS_CONNECTOR_PATH . 'includes/class-auth.php';
require_once WOOPOS_CONNECTOR_PATH . 'includes/class-orders-endpoint.php';
require_once WOOPOS_CONNECTOR_PATH . 'includes/class-sync-endpoints.php';
require_once WOOPOS_CONNECTOR_PATH . 'includes/class-email-marketing.php';
require_once WOOPOS_CONNECTOR_PATH . 'includes/class-admin-ui.php';

register_activation_hook(__FILE__, ['WooPOS_Activator', 'activate']);

add_action('before_woocommerce_init', function (): void {
    if (class_exists(\Automattic\WooCommerce\Utilities\FeaturesUtil::class)) {
        \Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility('custom_order_tables', __FILE__, true);
    }
});

add_action('plugins_loaded', function (): void {
    if (!class_exists('WooCommerce')) {
        return;
    }

    WooPOS_Email_Marketing::init();
    WooPOS_Admin_UI::init();

    add_action('rest_api_init', function (): void {
        WooPOS_Orders_Endpoint::register_routes();
        WooPOS_Sync_Endpoints::register_routes();
    });
});
