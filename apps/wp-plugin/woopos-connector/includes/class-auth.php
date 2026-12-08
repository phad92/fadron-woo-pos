<?php

if (!defined('ABSPATH')) {
    exit;
}

class WooPOS_Auth
{
    private const MAX_SKEW_SECONDS = 300;

    public static function verify_request(WP_REST_Request $request): bool|WP_Error
    {
        $secret = (string) get_option('woopos_connector_hmac_secret', '');
        if ($secret === '') {
            return new WP_Error('woopos_not_configured', 'WooPOS HMAC secret is not configured.', ['status' => 500]);
        }

        $terminal = (string) $request->get_header('x-woopos-terminal');
        $timestamp = (string) $request->get_header('x-woopos-timestamp');
        $signature = (string) $request->get_header('x-woopos-signature');

        if ($terminal === '' || $timestamp === '' || $signature === '') {
            return new WP_Error('woopos_unauthorized', 'Missing WooPOS authentication headers.', ['status' => 401]);
        }

        if (!ctype_digit($timestamp) || abs(time() - (int) $timestamp) > self::MAX_SKEW_SECONDS) {
            return new WP_Error('woopos_timestamp_expired', 'Request timestamp outside allowed window.', ['status' => 401]);
        }

        $canonical = implode('.', [
            $timestamp,
            strtoupper($request->get_method()),
            $request->get_route(),
            (string) $request->get_body(),
        ]);

        $expected = hash_hmac('sha256', $canonical, $secret);
        if (!hash_equals($expected, $signature)) {
            return new WP_Error('woopos_invalid_signature', 'Invalid WooPOS HMAC signature.', ['status' => 401]);
        }

        return true;
    }
}
