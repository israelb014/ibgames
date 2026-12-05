<?php
/**
 * Short link for IB Games – deployed to https://ib-fix.com/games/ (this folder only).
 *   /games          → https://israelb014.github.io/ibgames/
 *   /games/<repo>   → the same page, searched for that game (?q=<repo>)
 * Every redirect is a non-cacheable 302.
 */
declare(strict_types=1);

const SITE = 'https://israelb014.github.io/ibgames/';

$path = parse_url($_SERVER['REQUEST_URI'] ?? '/games', PHP_URL_PATH) ?: '/games';
$rest = trim((string)preg_replace('#^/games/?#', '', $path), '/');
$target = SITE;
if ($rest !== '' && preg_match('/^[A-Za-z0-9._-]{1,100}$/', $rest)) {
    $target .= '?q=' . rawurlencode($rest);
}
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('Location: ' . $target, true, 302);
exit;
