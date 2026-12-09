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
        $nonce = (string) $request->get_header('x-woopos-nonce');
        $signature = (string) $request->get_header('x-woopos-signature');

        if ($terminal === '' || $timestamp === '' || $nonce === '' || $signature === '') {
            return new WP_Error('woopos_unauthorized', 'Missing WooPOS authentication headers.', ['status' => 401]);
        }

        if (!preg_match('/^[a-zA-Z0-9_-]{16,64}$/', $nonce)) {
            return new WP_Error('woopos_invalid_nonce', 'Invalid WooPOS request nonce.', ['status' => 401]);
        }

        if (!ctype_digit($timestamp) || abs(time() - (int) $timestamp) > self::MAX_SKEW_SECONDS) {
            return new WP_Error('woopos_timestamp_expired', 'Request timestamp outside allowed window.', ['status' => 401]);
        }

        $allowed_raw = trim((string) get_option('woopos_allowed_terminals', ''));
        if ($allowed_raw !== '') {
            $allowed = array_filter(array_map('trim', explode(',', $allowed_raw)));
            if (!in_array($terminal, $allowed, true)) {
                return new WP_Error('woopos_terminal_forbidden', 'Terminal is not authorized.', ['status' => 403]);
            }
        }

        $query_params = $request->get_query_params();
        ksort($query_params);
        $canonical_query = http_build_query($query_params, '', '&', PHP_QUERY_RFC3986);

        $canonical = implode('.', [
            $timestamp,
            $nonce,
            $terminal,
            strtoupper($request->get_method()),
            $request->get_route(),
            $canonical_query,
            (string) $request->get_body(),
        ]);

        $expected = hash_hmac('sha256', $canonical, $secret);
        if (!hash_equals($expected, $signature)) {
            return new WP_Error('woopos_invalid_signature', 'Invalid WooPOS HMAC signature.', ['status' => 401]);
        }

        $replay_key = 'woopos_nonce_' . hash('sha256', $terminal . '|' . $nonce);
        if (get_transient($replay_key) !== false) {
            return new WP_Error('woopos_replay_detected', 'Replay request rejected.', ['status' => 401]);
        }
        set_transient($replay_key, 1, self::MAX_SKEW_SECONDS);

        return true;
    }
}
