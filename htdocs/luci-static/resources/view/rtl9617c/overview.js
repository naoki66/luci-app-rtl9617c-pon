// SPDX-License-Identifier: Apache-2.0

'use strict';
'require dom';
'require poll';
'require rpc';
'require uci';
'require view';

var callStatus = rpc.declare({
	object: 'luci.rtl9617c-pon',
	method: 'status',
	expect: { '': {} },
	reject: true
});

var STYLESHEET = 'rtl9617c/onu-status.css';
var STYLESHEET_REV = '20261227a';

function modeNeedsReboot(line, configured) {
	var active = line && line.active_mode;

	if (!configured || !active || active === 'none')
		return false;
	return configured !== active;
}

function modeBanner(lines) {
	var pending = (lines || []).filter(function(item) {
		var line = (item && item.line) || {};
		var configured = line.configured_mode || (item.section && item.section.mode) || '';

		return modeNeedsReboot(line, configured);
	});

	if (!pending.length)
		return null;
	return E('div', { 'class': 'alert-message warning' }, [
		E('strong', {}, _('PON mode change pending')),
		E('p', {}, _('The configured PON mode differs from the active mode. A system reboot is required to activate it.'))
	]);
}

/*
 * The PON views follow luci-theme-argon: cards, tables, buttons and the type
 * scale all come from the theme. Only the metric grid, the metric tiles and
 * the status dots are ours, and they are loaded from a single stylesheet once
 * per document.
 */
function ensureStylesheet() {
	var href;

	if (document.querySelector('link[data-onu-stylesheet]'))
		return;

	href = (typeof L.resource == 'function') ? L.resource(STYLESHEET) : null;

	if (!href)
		href = ((L.env && L.env.base_url) || '/luci-static/resources') + '/' + STYLESHEET;

	/* Same cache key in every PON view: bump it whenever onu.css changes. */
	document.head.appendChild(E('link', {
		'rel': 'stylesheet',
		'href': href + '?v=' + STYLESHEET_REV,
		'data-onu-stylesheet': ''
	}));
}

function isEponMode(mode) {
	return mode === 'epon' || (mode || '').indexOf('epon-') === 0;
}

function modeLabel(mode) {
	switch (mode) {
	case 'gpon': return _('GPON 2.5G/1.25G');
	case 'xgpon': return _('XG-PON 10G/2.5G');
	case 'xgspon': return _('XGS-PON 10G/10G');
	case 'epon': return _('EPON 1G/1G');
	case 'epon-d10g': return _('10G-EPON 10G/1G');
	case 'epon-bi10g': return _('10G-EPON 10G/10G');
	case 'epon-1g': return _('EPON 1G/1G');
	case 'epon-10g-1g': return _('10G-EPON 10G/1G');
	case 'epon-10g-10g': return _('10G-EPON 10G/10G');
	case 'none': return _('Not active');
	default: return mode || _('Not active');
	}
}

function getLineModes(item) {
	var line = item.line || {};
	var configured = line.configured_mode || item.section.mode || '';
	var active = line.active_mode;

	if (active === 'none')
		active = '';

	return {
		configured: configured,
		active: active,
		shown: active || configured,
		pending: line.mode_pending === true || modeNeedsReboot(line, configured)
	};
}

function displayBoolean(value) {
	if (value === true || value === 1 || value === '1')
		return _('Yes', 'PON status boolean');
	if (value === false || value === 0 || value === '0')
		return _('No', 'PON status boolean');
	return _('Unknown');
}

/*
 * The armed row answers "what is PLOAM sending". When the credential is
 * latched, print the value itself behind the yes/no answer so the operator can
 * compare it with what the OLT expects without opening another page.
 */
function armedRegistrationId(registration) {
	var configured = registration.registration_id_configured;
	var value = registration.registration_id;

	if (configured !== true || !value)
		return displayBoolean(configured);

	return E('span', {}, [ displayBoolean(true), ' — ', value ]);
}

/*
 * A module that neither drives nor receives light reports 0 uW, which the agent
 * converts to -40 dBm: that is the bottom of the scale, not a measurement, so
 * the tile says "Not ready" instead of printing a number that would read as a
 * reading far outside the normal range.
 */
function noLightReading(field, value) {
	if (field !== 'rx_power_dbm' && field !== 'tx_power_dbm')
		return false;

	return isFinite(value) && value <= -40;
}

/*
 * A measurement is carried by its number and only qualified by its unit, so
 * the unit is rendered smaller and muted next to the reading.
 */
function frontendReading(frontend, field, unit) {
	var value;

	if (frontend.error)
		return _('Read failed');
	if (!Object.prototype.hasOwnProperty.call(frontend, field))
		return _('Not supported');

	value = Number(frontend[field]);
	if (frontend[field] == null || frontend[field] === '' || !isFinite(value))
		return _('Unknown');

	if (noLightReading(field, value))
		return _('Not ready');

	/* One LTR atom: in RTL the bidi algorithm would otherwise move the minus
	   sign and the unit around the number once the reading sits inside a
	   .onu-state flex row. */
	return E('span', { 'class': 'onu-reading' }, [
		E('span', { 'class': 'onu-num' }, value.toFixed(2)),
		E('span', { 'class': 'onu-unit' }, unit)
	]);
}

function displayLifecycle(value) {
	switch (value) {
	case 'stopped': return _('Stopped');
	case 'wait-optical-signal': return _('Waiting for optical signal');
	case 'pma-configured': return _('PMA configured');
	case 'wait-line-sync': return _('Waiting for line synchronization');
	case 'protocol-activating': return _('Protocol activation in progress');
	case 'operational': return _('Operational');
	case 'error': return _('Error');
	default: return value || _('Unknown');
	}
}

function displayMpcpState(value) {
	switch (value) {
	case 'wait': return _('Waiting for discovery');
	case 'registering': return _('Waiting for Discovery Gate');
	case 'register-request': return _('Register Request sent');
	case 'register-pending': return _('Register received; ACK pending');
	case 'registered': return _('Registered');
	case 'denied': return _('Registration denied');
	default: return value || _('Unknown');
	}
}

/*
 * The seven ONU states are ITU-T protocol identifiers, so they print verbatim
 * in every locale: the tile reads "O5 — Operation" in English and in Chinese
 * alike. They are deliberately not wrapped in _(), which is what keeps a
 * translation catalog from turning them into prose.
 */
function displayOnuState(value) {
	switch (value) {
	case 'O1': return 'O1 — Initial';
	case 'O2': return 'O2 — Standby';
	case 'O3': return 'O3 — Serial-Number';
	case 'O4': return 'O4 — Ranging';
	case 'O5': return 'O5 — Operation';
	case 'O6': return 'O6 — POPUP';
	case 'O7': return 'O7 — Emergency-Stop';
	default: return value || _('Unknown');
	}
}

function displaySync(value) {
	if (value === 'not-applicable') return _('Not applicable');
	switch (value) {
	case 'hunt': return _('Hunt');
	case 'pre-sync': return _('Pre-sync');
	case 'in-sync': return _('Synchronized');
	case 're-sync': return _('Re-synchronizing');
	default: return value || _('Unknown');
	}
}

function displayAuthentication(value) {
	switch (value) {
	case 'not-requested': return _('OLT did not request authentication');
	case 'pending': return _('Pending');
	case 'not-reported': return _('Not reported');
	case 'not-authenticated': return _('Not authenticated');
	case 'accepted': return _('Accepted');
	case 'rejected': return _('Rejected');
	case 'loid-not-found': return _('LOID does not exist');
	case 'password-mismatch': return _('LOID exists, but the password is incorrect');
	case 'loid-conflict': return _('LOID is already authenticated by another ONU');
	case 'reserved-status': return _('Reserved authentication status');
	default: return value || _('Unknown');
	}
}

function displayBackendState(value) {
	switch (value) {
	case 'inactive': return _('PON line stopped');
	case 'waiting-for-gem': return _('Waiting for GEM configuration');
	case 'waiting-for-alloc-id': return _('Waiting for PLOAM Alloc-ID assignment');
	case 'alloc-id-timeout': return _('PLOAM did not assign the Alloc-IDs in time');
	case 'kernel-mapping-present': return _('Existing kernel mapping');
	case 'applied': return _('Applied');
	case 'multiple-gems-unsupported': return _('Multiple data paths require packet classification');
	case 'apply-failed': return _('Failed to apply mapping');
	case 'clear-failed': return _('Failed to clear mapping');
	default: return value || _('Unknown');
	}
}

function displayCtcDiscovery(value) {
	switch (value) {
	case 'passive-wait': return _('Waiting for CTC discovery');
	case 'version-offered': return _('CTC version offered');
	case 'operational': return _('Operational');
	default: return value || _('Unknown');
	}
}

function displayVlanMode(value) {
	switch (value) {
	case 0: return _('Transparent');
	case 1: return _('Tag');
	case 2: return _('Translation');
	case 3: return _('N:1 aggregation');
	case 4: return _('Trunk');
	default: return _('Not provisioned');
	}
}

function displayOmciVlanIds(values) {
	if (Array.isArray(values.vlan_ids) && values.vlan_ids.length > 0)
		return values.vlan_ids.join(', ');
	if (values.data_path_all_vlans === true)
		return _('Any VLAN (transparent)');
	return _('Not provisioned');
}

function multicastDownstreamTagName(value) {
	var labels = {
		0: _('Transparent'),
		1: _('Strip outer VLAN tag'),
		2: _('Add tag'),
		3: _('Replace TCI'),
		4: _('Replace VID'),
		5: _('Add tag from service package'),
		6: _('Replace TCI from service package'),
		7: _('Replace VID from service package')
	};

	return labels[value];
}

/*
 * Class 309 attribute 16 carries a VLAN only for the add and replace codes.
 * Carriers commonly provision the stripping code instead, which describes the
 * tag action and no VLAN at all, so the row has to say that the OLT did not
 * name a VLAN rather than leaving it looking unprovisioned.
 */
function displayMulticastVlanIds(values) {
	if (!Array.isArray(values.multicast_vlan_ids))
		return _('Not reported');
	if (values.multicast_vlan_ids.length > 0)
		return values.multicast_vlan_ids.join(', ');
	return _('Not provisioned');
}

function displayMulticastTagAction(values) {
	if (!Array.isArray(values.multicast_downstream_tag_controls))
		return _('Not reported');
	if (values.multicast_downstream_tag_controls.length > 0) {
		var labels = values.multicast_downstream_tag_controls
			.map(multicastDownstreamTagName)
			.filter(function(label) { return !!label; });

		if (labels.length > 0)
			return labels.join(', ');
	}
	return _('Not provisioned');
}

function displayIgmpUpstreamVlanIds(values) {
	if (!Array.isArray(values.igmp_upstream_vlan_ids))
		return _('Not reported');
	if (values.igmp_upstream_vlan_ids.length > 0)
		return values.igmp_upstream_vlan_ids.join(', ');
	if (Array.isArray(values.igmp_upstream_tag_controls) &&
	    values.igmp_upstream_tag_controls.indexOf(0) >= 0)
		return _('Unchanged');
	return _('Not provisioned');
}

function displayIgmpTagControl(values) {
	var labels = {
		0: _('Transparent'),
		1: _('Add tag'),
		2: _('Replace TCI'),
		3: _('Replace VID')
	};

	if (!Array.isArray(values.igmp_upstream_tag_controls))
		return _('Not reported');
	return values.igmp_upstream_tag_controls.length > 0
		? values.igmp_upstream_tag_controls.map(function(value) {
			return labels[value] || String(value);
		}).join(', ')
		: _('Not provisioned');
}

function displayBroadcastKeys(values) {
	if (!Array.isArray(values.broadcast_key_indexes))
		return _('Not reported');
	if (!values.enhanced_security)
		return _('Enhanced security disabled');
	return values.broadcast_key_indexes.length > 0
		? _('Key index %s').format(values.broadcast_key_indexes.join(', ')) : _('Not provisioned');
}

function formatByteCount(value) {
	var amount = Number(value);
	var units = [ 'B', 'KiB', 'MiB', 'GiB', 'TiB' ];
	var index = 0;

	if (value == null || value === '' || !isFinite(amount))
		return _('Unknown');

	while (Math.abs(amount) >= 1024 && index < units.length - 1) {
		amount /= 1024;
		index++;
	}

	return (index === 0 ? String(Math.round(amount)) :
		amount.toFixed(amount >= 100 ? 0 : 1)) + ' ' + units[index];
}

function displayCounter(value) {
	if (value == null || value === '')
		return '—';
	return String(value);
}

function formatPortMtu(dev) {
	var parts = [];

	if (!dev)
		return _('Unknown');
	if (dev.mtu != null && dev.mtu !== '')
		parts.push('MTU ' + dev.mtu);
	if (dev.max_mtu != null && dev.max_mtu !== '')
		parts.push('Max ' + dev.max_mtu);
	if (dev.qdisc)
		parts.push(dev.qdisc);
	return parts.length ? parts.join(' · ') : _('Unknown');
}

function portLinkSpeed(dev) {
	var link = (dev && dev.link) || {};
	var speed = Number(link.speed);

	if (!portConnected(dev) || !isFinite(speed) || speed <= 0 || speed >= 4294967295)
		return null;
	return speed + ' Mbps';
}

function portConnected(dev) {
	var link = (dev && dev.link) || {};

	return link.carrier === true || link.carrier === 1 || link.carrier === '1';
}

function portState(dev, present) {
	if (!present)
		return { severity: '', text: _('Absent') };
	if (portConnected(dev))
		return { severity: 'ok', text: _('Connected') };
	return { severity: '', text: _('Disconnected') };
}

function displayPathVlan(candidate) {
	var vlan;

	if (candidate.vlan_id == null || candidate.vlan_id === '')
		return _('Unknown');
	vlan = Number(candidate.vlan_id);
	if (vlan === 65535)
		return _('Any / Transparent');
	if (vlan === 65534)
		return _('Untagged');
	if (vlan === 65533)
		return _('Any tagged VLAN');
	return isFinite(vlan) ? String(vlan) : _('Unknown');
}

function displayPathAlloc(candidate) {
	if (candidate.multicast || Number(candidate.alloc_id) === 65535)
		return _('— (Downstream only)');
	return candidate.alloc_id == null ? _('Unknown') : String(candidate.alloc_id);
}

function displayPathPbit(value) {
	var mask = Number(value);
	var bits = [];

	if (value == null || value === '' || !isFinite(mask))
		return _('Unknown');
	if (mask === 0)
		return _('Not specified');
	if (mask === 0xff)
		return _('Any');
	for (var bit = 0; bit < 8; bit++)
		if (mask & (1 << bit))
			bits.push(String(bit));
	return bits.length ? bits.join(', ') : _('Not specified');
}

function displayPathTcont(candidate) {
	if (candidate.tcont_index == null || candidate.tcont_index === '')
		return null;
	return String(candidate.tcont_index);
}

function displayPathQueue(candidate) {
	if (candidate.queue == null || candidate.queue === '')
		return '—';
	return String(candidate.queue);
}

function displayPathUpstreamAes(candidate, multicast) {
	if (multicast)
		return _('AES N/A');
	if (candidate.upstream_aes === true)
		return _('AES on');
	if (candidate.upstream_aes === false)
		return _('AES off');
	return _('Not reported');
}

function displayPathUpstreamAesLong(candidate, multicast) {
	if (multicast)
		return _('N/A (Downstream only)');
	if (candidate.upstream_aes === true)
		return _('Enabled');
	if (candidate.upstream_aes === false)
		return _('Disabled');
	return _('Not reported');
}

/*
 * Severity is a visual reinforcement only. Each tile and row still prints the
 * state as text, so the page stays readable without colour.
 */
function lifecycleSeverity(value) {
	switch (value) {
	case 'operational': return 'ok';
	case 'error': return 'error';
	case 'wait-optical-signal':
	case 'pma-configured':
	case 'wait-line-sync':
	case 'protocol-activating': return 'pending';
	default: return '';
	}
}

function booleanSeverity(value) {
	if (value === true || value === 1 || value === '1')
		return 'ok';
	if (value === false || value === 0 || value === '0')
		return 'error';
	return '';
}

/* A false readiness flag is expected while the line is starting or stopped. */
function lineBooleanSeverity(value, line) {
	var severity = booleanSeverity(value);
	if (severity !== 'error')
		return severity;
	if (line.lifecycle === 'stopped')
		return '';
	return line.lifecycle === 'operational' || line.lifecycle === 'error' ? 'error' : 'pending';
}

function syncSeverity(value) {
	if (value === 'in-sync')
		return 'ok';
	return value === 'hunt' || value === 'pre-sync' || value === 're-sync' ? 'pending' : '';
}

function onuStateSeverity(value) {
	if (value === 'O5')
		return 'ok';
	if (value === 'O7')
		return 'error';
	return /^O[1-6]$/.test(value || '') || value === 'O2_3' ? 'pending' : '';
}

function mpcpSeverity(value) {
	if (value === 'registered')
		return 'ok';
	if (value === 'denied')
		return 'error';
	return [ 'wait', 'registering', 'register-request', 'register-pending' ].indexOf(value) >= 0 ?
		'pending' : '';
}

function authenticationSeverity(value) {
	switch (value) {
	case 'accepted': return 'ok';
	case 'pending':
	case 'not-reported':
	case 'not-requested': return 'pending';
	case 'not-authenticated':
	case 'rejected':
	case 'loid-not-found':
	case 'password-mismatch':
	case 'loid-conflict':
	case 'reserved-status': return 'error';
	default: return '';
	}
}

/*
 * Optical readings get the same three-level dot as the overview card
 * (luci-app-pon-status, view/status/include/29a_pon.js powerStatus()), so the
 * two pages can never disagree about one reading:
 *
 *   RX (dBm)  > -8 overload | -27..-8 normal | -29..-27 near the limit | < -29 fault
 *   TX (dBm)  > 7 overload  | 5..7 slightly high | 0.5..5 good | -5..0.5 near limit | < -5 fault
 *
 * A failed module read is a fault in its own right. No light, or a field the
 * module does not report, gets no dot: there is nothing to grade, and the
 * "Optical signal detected" tile already says the line is dark.
 */
function opticalSeverity(frontend, line, field, kind) {
	var value;

	if (frontend.error)
		return 'error';

	if (!Object.prototype.hasOwnProperty.call(frontend, field) ||
	    frontend[field] == null || frontend[field] === '' ||
	    line.optical_signal === false || line.optical_signal === 0 ||
	    line.optical_signal === '0')
		return '';

	value = Number(frontend[field]);

	if (!isFinite(value))
		return '';

	if (kind === 'rx') {
		if (value > -8 || value < -29)
			return 'error';
		if (value < -27)
			return 'pending';
		return 'ok';
	}

	if (value > 7 || value < -5)
		return 'error';
	if (value >= 5 || value < 0.5)
		return 'pending';
	return 'ok';
}

/*
 * Temperature has no counterpart on the overview card. Commercial optical
 * modules are rated for 0..70 degC; ten degrees of headroom separate "near
 * the limit" from "out of range". These are conservative warning lines, not
 * a module datasheet - change them if an industrial-grade module is fitted.
 */
function temperatureSeverity(frontend) {
	var value;

	if (frontend.error)
		return 'error';
	if (!Object.prototype.hasOwnProperty.call(frontend, 'temperature_celsius'))
		return '';
	if (frontend.temperature_celsius == null || frontend.temperature_celsius === '')
		return '';

	value = Number(frontend.temperature_celsius);

	if (!isFinite(value))
		return '';
	if (value >= 80 || value <= -20)
		return 'error';
	if (value >= 70 || value <= 0)
		return 'pending';
	return 'ok';
}

/*
 * The two identity tiles are not health states: their dot only says whether
 * the value has actually been reported. The text beside it is the answer
 * itself - a vendor code, or "Not reported" - so no extra label is needed.
 */
function reportedSeverity(value) {
	return (value != null && String(value).trim() !== '') ? 'ok' : 'pending';
}

function authModeSeverity(mode) {
	return authModeName(mode) ? 'ok' : 'pending';
}

/*
 * A number does not spell out its own condition. The dot is decorative
 * (aria-hidden), so the tile also carries a short plain-language reading in
 * its title; colour is never the only carrier of meaning.
 */
function measurementHint(frontend, field, severity) {
	var value;

	if (frontend.error)
		return _('Read failed');
	if (!severity)
		return '';
	if (field === 'tx_power_dbm') {
		value = Number(frontend[field]);
		if (isFinite(value)) {
			if (severity === 'pending' && value >= 5)
				return _('Slightly high');
			if (severity === 'error' && value > 7)
				return _('Overload');
		}
	}

	switch (severity) {
	case 'ok': return _('Within the normal range');
	case 'pending': return _('Close to the alarm threshold');
	case 'error': return _('Outside the normal range');
	default: return '';
	}
}

/*
 * The agent resolves the mode to exactly one of the two names, including for a
 * configuration written before the option existed, so anything else is a value
 * this page does not understand rather than a third mode.
 */
function authModeName(mode) {
	switch (mode) {
	/* The same words head the authentication-result tile, in a different sense. */
	case 'loid': return _('LOID authentication', 'PON authentication mode');
	case 'password': return _('Password authentication', 'PON authentication mode');
	default: return null;
	}
}

/*
 * The protocol fold names the credential the agent actually presents, so the
 * value next to it is the one the OLT sees. A password-authenticated line has
 * no LOID to show, and its registration ID travels in PLOAM, not in the
 * protocol status - it is passed in from the line status instead.
 */
function credentialRow(values, registration) {
	var registrationId = registration ? registration.registration_id : null;
	var loid = values.loid;

	if (values.auth_mode === 'password') {
		return listRow(_('Registration-ID configured locally'),
			(registrationId && registrationId !== 'default-zero') ?
				(hexToText(registrationId) || registrationId) :
				_('Not configured'),
			credentialSeverity(values));
	}

	if (values.auth_mode === 'loid') {
		return listRow(_('LOID configured locally'),
			(loid === undefined) ? displayBoolean(values.loid_configured) :
				(loid ? loid : _('Not configured')),
			credentialSeverity(values));
	}

	/* An agent too old to report the mode: say what is known, nothing more. */
	return listRow(_('LOID configured locally'),
		displayBoolean(values.loid_configured), credentialSeverity(values));
}

function credentialSeverity(values) {
	/* Password authentication needs no LOID, however the config reads. */
	if (values.auth_mode === 'password')
		return '';

	/*
	 * The OLT was told there is a LOID to look up, so an empty one genuinely
	 * cannot be answered.
	 */
	if (values.ctc_loid_advertised)
		return values.loid_configured ? 'ok' : 'error';

	return values.loid_configured ? 'ok' : '';
}

/*
 * The result tile answers one question - did this line authenticate - and the
 * answer depends on the credential, so the tile follows the mode.
 *
 * LOID authentication is settled by the OLT: it looks the LOID up and writes
 * the outcome into the CTC LOID Authentication ME, which is what the tile
 * prints. An agent that does not offer that ME has no outcome to print, and
 * saying so beats sitting on "not reported", which reads as an authentication
 * that never completed. An agent too old to report the flag keeps the old
 * reading.
 *
 * In password mode, show PLOAM registration progress separately from the
 * advertised CTC LOID class, which carries no credentials in that mode.
 */
function loidAuthenticationAdvertised(values) {
	return values.ctc_loid_advertised !== false;
}

function passwordAuthentication(values) {
	return values.auth_mode === 'password';
}

function authenticationLabel(values) {
	return passwordAuthentication(values) ?
		_('PLOAM registration') :
		_('LOID authentication');
}

/*
 * Everything below O5 is an authentication that has not finished yet, and O7 is
 * one that came back refused: the OLT denied the serial number, so upstream
 * stays off until it enables the serial number again or the line is restarted.
 * O2_3 is kept only for older drivers, which reported O2 and O3 as that single
 * value; the current driver reports O3 and O6 separately while still sharing
 * the MAC's single ACTIVATION_ST encoding.
 */
function displayRegistrationResult(registration) {
	switch (registration ? registration.onu_state : null) {
	case 'O5': return 'O5';
	case 'O7': return _('Not authenticated');
	case 'O1':
	case 'O2':
	case 'O3':
	case 'O2_3':
	case 'O4':
	case 'O6': return _('Pending');
	default: return _('Unknown');
	}
}

function registrationResultSeverity(registration) {
	switch (registration ? registration.onu_state : null) {
	case 'O5': return 'ok';
	case 'O7': return 'error';
	case 'O1':
	case 'O2':
	case 'O3':
	case 'O2_3':
	case 'O4':
	case 'O6': return 'pending';
	default: return '';
	}
}

function displayAuthenticationResult(values, registration) {
	if (passwordAuthentication(values))
		return displayRegistrationResult(registration);

	if (loidAuthenticationAdvertised(values))
		return displayAuthentication(values.authentication_meaning);

	return _('Not applicable');
}

function authenticationResultSeverity(values, registration) {
	if (passwordAuthentication(values))
		return registrationResultSeverity(registration);

	if (loidAuthenticationAdvertised(values))
		return authenticationSeverity(values.authentication_meaning);

	return '';
}

function hasOwn(value, key) {
	return Object.prototype.hasOwnProperty.call(value || {}, key);
}

function omciAuthFailureReason(code) {
	switch (Number(code)) {
	case 2: return displayAuthentication('loid-not-found');
	case 3: return displayAuthentication('password-mismatch');
	case 4: return displayAuthentication('loid-conflict');
	default: return null;
	}
}

function oamAuthFailureReason(code) {
	switch (Number(code)) {
	case 1: return displayAuthentication('loid-not-found');
	case 2: return displayAuthentication('password-mismatch');
	case 3: return displayAuthentication('loid-conflict');
	default: return null;
	}
}

function formatAuthFailure(code, protocol) {
	var n = Number(code);
	var hex, reason;

	if (code == null || code === '' || !isFinite(n) || n <= 0)
		return null;
	hex = n.toString(16);
	if (hex.length < 2)
		hex = '0' + hex;
	hex = '0x' + hex;
	reason = protocol === 'oam' ? oamAuthFailureReason(n) : omciAuthFailureReason(n);
	return reason ? reason + ' (' + hex + ')' : _('Failure code %s').format(hex);
}

function firstAuthFailureCode(values, keys, minimum) {
	var i, raw, code;

	for (i = 0; i < keys.length; i++) {
		raw = values[keys[i]];
		if (raw == null || raw === '')
			continue;
		code = Number(raw);
		if (isFinite(code) && code >= minimum)
			return code;
	}
	return null;
}

function omciFailureCode(values) {
	var code = firstAuthFailureCode(values, [
		'last_authentication_failure',
		'last_auth_failure',
		'last_auth',
		'authentication_failure'
	], 2);

	if (code != null)
		return code;

	code = Number(values.authentication_status);
	if (isFinite(code) && code >= 2)
		return code;

	switch (values.authentication_meaning) {
	case 'loid-not-found': return 2;
	case 'password-mismatch': return 3;
	case 'loid-conflict': return 4;
	default: return null;
	}
}

function oamFailureCode(values) {
	return firstAuthFailureCode(values, [
		'last_authentication_failure',
		'last_auth_failure',
		'authentication_failure'
	], 1);
}

/*
 * Last auth failure is read from the retained daemon field first; older
 * daemons only expose the current failure, which is still shown. GPON/XGS-PON
 * reports CTC LOID results through OMCI (codes 2/3/4), while EPON reports the
 * same reasons through CTC OAM (codes 1/2/3), so the two protocols decode
 * their own code spaces. A protocol that is not active says "Not applicable"
 * instead of pretending the other protocol's result is missing.
 */
function omciLastAuthFailure(values) {
	var code = omciFailureCode(values);

	if (code != null)
		return { value: formatAuthFailure(code, 'omci'), severity: 'error' };
	if (passwordAuthentication(values) || !loidAuthenticationAdvertised(values))
		return { value: _('Not applicable'), severity: '' };
	if (hasOwn(values, 'last_authentication_failure') ||
	    values.authentication_status != null ||
	    (values.authentication_meaning && values.authentication_meaning !== 'not-reported'))
		return { value: _('None recorded'), severity: '' };
	return { value: _('Not reported'), severity: '' };
}

function oamLastAuthFailure(values) {
	var code = oamFailureCode(values);

	if (code != null)
		return { value: formatAuthFailure(code, 'oam'), severity: 'error' };
	if (values.operator !== 'ctc')
		return { value: _('Not applicable'), severity: '' };
	if (values.authentication_status === 'rejected')
		return { value: _('Not reported'), severity: 'error' };
	if (hasOwn(values, 'last_authentication_failure') ||
	    values.authentication_status === 'accepted' ||
	    values.authentication_status === 'pending' ||
	    values.authentication_status === 'not-requested' ||
	    values.authentication_status === 'not-authenticated')
		return { value: _('None recorded'), severity: '' };
	return { value: _('Not reported'), severity: '' };
}

function formatDuration(ms) {
	var amount = Number(ms);
	var seconds, days, hours, minutes, parts = [];

	if (ms == null || ms === '' || !isFinite(amount) || amount < 0)
		return '—';

	seconds = Math.floor(amount / 1000);
	days = Math.floor(seconds / 86400);
	seconds %= 86400;
	hours = Math.floor(seconds / 3600);
	seconds %= 3600;
	minutes = Math.floor(seconds / 60);
	seconds %= 60;

	if (days)
		parts.push(_('%d d').format(days));
	if (hours)
		parts.push(_('%d h').format(hours));
	if (minutes)
		parts.push(_('%d min').format(minutes));
	if (seconds || !parts.length)
		parts.push(_('%d s').format(seconds));
	return parts.join(' ');
}

function displayOamAuthMode(value) {
	var known = authModeName(value);

	if (known)
		return known;
	if (value === 'mac')
		return _('MAC authentication');
	if (value === 'none')
		return _('None');
	return _('Not reported');
}

function displayOamAuthSource(value) {
	switch (value) {
	case 'ctc-result': return _('CTC authentication result');
	case 'ctc-set-progress': return _('CTC service provisioning');
	case 'mac-discovery': return _('MAC discovery');
	case 'none': return _('None');
	default: return _('Not reported');
	}
}

/*
 * Newer OAM daemons report one entry per LLID session in `llids`. Older ones
 * only expose the aggregate OAM fields, so the same rows are still built from
 * what the line and the agent did report instead of hiding the group.
 */
function oamSessions(values, registration) {
	var sessions = Array.isArray(values.llids) ? values.llids.filter(function(session) {
		return session && typeof session === 'object';
	}) : [];
	var synthesized, state;

	if (sessions.length)
		return sessions;

	state = values.authentication_status;
	synthesized = {
		llid_index: 0,
		discovery_stable: values.ieee_discovery_completed === true &&
			(values.operator !== 'ctc' || values.ctc_discovery_state === 'operational'),
		discovery_state: values.ctc_discovery_state,
		auth_state: state
	};
	if (registration && registration.mpcp_state)
		synthesized.registered = registration.mpcp_state === 'registered';
	else if (values.channel_available != null)
		synthesized.registered = values.channel_available === true;
	synthesized.auth_mode = hasOwn(values, 'auth_mode') ? values.auth_mode :
		(values.operator !== 'ctc' ? 'none' :
			((values.loid_configured || state === 'pending' ||
			  state === 'accepted' || state === 'rejected') ? 'loid' :
				(synthesized.discovery_stable ? 'mac' : 'none')));
	synthesized.auth_source = hasOwn(values, 'auth_source') ? values.auth_source :
		(values.operator === 'ctc' &&
		 (state === 'accepted' || state === 'rejected') ? 'ctc-result' : 'none');
	if (hasOwn(values, 'auth_duration_ms'))
		synthesized.auth_duration_ms = values.auth_duration_ms;
	if (values.rx_frames != null)
		synthesized.rx_frames = values.rx_frames;
	else if (values.rx_messages != null)
		synthesized.rx_frames = values.rx_messages;
	if (values.tx_frames != null)
		synthesized.tx_frames = values.tx_frames;
	else if (values.tx_messages != null)
		synthesized.tx_frames = values.tx_messages;
	if (hasOwn(values, 'authentication_failure'))
		synthesized.auth_failure = values.authentication_failure;
	if (hasOwn(values, 'last_authentication_failure'))
		synthesized.last_auth_failure = values.last_authentication_failure;
	return [ synthesized ];
}

function oamSessionTitle(session, registration, index) {
	var llid = session.llid;

	if ((llid == null || llid === '') && registration &&
	    registration.llid_valid !== false && registration.llid != null)
		llid = registration.llid;
	if (llid == null || llid === '')
		llid = session.llid_index != null ? session.llid_index : index;
	return 'LLID ' + llid;
}

function oamSessionRegistered(session, values) {
	if (typeof session.registered === 'boolean')
		return session.registered;
	if (values.channel_available === true)
		return true;
	if (values.channel_available === false)
		return false;
	return null;
}

function oamSessionDiscovery(session, values) {
	var state = session.discovery_state || values.ctc_discovery_state;

	if (session.discovery_stable === true)
		return { value: _('Stable'), severity: 'ok' };
	if (values.operator !== 'ctc')
		return { value: _('Waiting for discovery'),
			severity: values.channel_available === true ? 'pending' : '' };
	if (state === 'passive-wait' || state === 'version-offered' || state === 'operational')
		return { value: displayCtcDiscovery(state),
			severity: state === 'operational' ? 'pending' : ctcSeverity(state) };
	return { value: _('Not reported'), severity: '' };
}

function oamSessionAuthState(session, values) {
	var state = session.auth_state != null ? session.auth_state : values.authentication_status;

	if (values.operator !== 'ctc')
		return { value: _('Not applicable'), severity: '' };
	if (state == null)
		return { value: _('Not reported'), severity: '' };
	return { value: displayAuthentication(state), severity: authenticationSeverity(state) };
}

function oamSessionDuration(session, values) {
	var state = session.auth_state != null ? session.auth_state : values.authentication_status;
	var raw = session.auth_duration_ms != null ? session.auth_duration_ms : values.auth_duration_ms;

	if (values.operator !== 'ctc')
		return _('Not applicable');
	if (state !== 'accepted')
		return '—';
	return formatDuration(raw);
}

function oamSessionFrames(session, values) {
	var rx = session.rx_frames != null ? session.rx_frames : values.rx_messages;
	var tx = session.tx_frames != null ? session.tx_frames : values.tx_messages;

	return _('%s / %s').format(rx == null ? '—' : rx, tx == null ? '—' : tx);
}

function oamSessionFailure(session, values) {
	var code = firstAuthFailureCode(session, [ 'auth_failure', 'last_auth_failure' ], 1);

	if (code != null)
		return { value: formatAuthFailure(code, 'oam'), severity: 'error' };
	if (values.operator !== 'ctc')
		return { value: _('Not applicable'), severity: '' };
	if (session.auth_state === 'rejected')
		return { value: _('Not reported'), severity: 'error' };
	if (hasOwn(session, 'last_auth_failure') ||
	    session.auth_state === 'accepted' ||
	    session.auth_state === 'pending' ||
	    session.auth_state === 'not-requested' ||
	    session.auth_state === 'not-authenticated')
		return { value: _('None recorded'), severity: '' };
	return { value: _('Not reported'), severity: '' };
}

function oamSessionRows(session, values) {
	var ctc = values.operator === 'ctc';
	var registered = oamSessionRegistered(session, values);
	var discovery = oamSessionDiscovery(session, values);
	var authState = oamSessionAuthState(session, values);
	var failure = oamSessionFailure(session, values);
	var mode = session.auth_mode != null ? session.auth_mode : values.auth_mode;
	var source = session.auth_source != null ? session.auth_source : values.auth_source;

	return [
		listRow(_('Registration state'),
			registered === true ? _('Registered') :
				(registered === false ? _('Not registered') : _('Unknown')),
			registered === true ? 'ok' :
				(registered === false && values.channel_available === true ? 'pending' : '')),
		listRow(_('OAM discovery'), discovery.value, discovery.severity),
		listRow(_('Authentication mode'),
			ctc ? displayOamAuthMode(mode) : _('Not applicable')),
		listRow(_('Authentication source'),
			ctc ? displayOamAuthSource(source) : _('Not applicable')),
		listRow(_('Authentication state'), authState.value, authState.severity),
		listRow(_('Authentication duration'), oamSessionDuration(session, values)),
		listRow(_('Frames RX / TX'), oamSessionFrames(session, values)),
		listRow(_('Rejection reason'), failure.value, failure.severity)
	];
}

function backendSeverity(value) {
	switch (value) {
	case 'applied': return 'ok';
	case 'inactive': return '';
	case 'alloc-id-timeout':
	case 'multiple-gems-unsupported':
	case 'apply-failed':
	case 'clear-failed': return 'error';
	default: return 'pending';
	}
}

function ctcSeverity(value) {
	if (value === 'operational')
		return 'ok';
	if (value === 'passive-wait' || value === 'version-offered')
		return 'pending';
	return '';
}

/* Normalize the vendor/text form and the driver's eight-byte hex serial. */
function serialToHex(value) {
	var text = String(value || '').trim();
	var vendor, serial;

	if (!text)
		return null;

	if (/^[0-9a-fA-F]{16}$/.test(text))
		return text.toUpperCase();

	if (/^[0-9a-zA-Z]{4}[0-9a-fA-F]{8}$/.test(text)) {
		vendor = text.substring(0, 4);
		serial = text.substring(4).toUpperCase();

		return Array.prototype.map.call(vendor, function(character) {
			return ('0' + character.charCodeAt(0).toString(16)).slice(-2);
		}).join('').toUpperCase() + serial;
	}

	return text;
}

/*
 * Identity fields (PON SN, Registration-ID) travel as fixed-width binary
 * and reach status as hex. Decode the valid bytes into text for the rows
 * that show a locally configured value.
 */
function hexToText(value) {
	var text = String(value || '').trim();
	var bytes = [];

	if (!text || text.length % 2 || !/^[0-9a-fA-F]+$/.test(text))
		return null;

	for (var i = 0; i < text.length; i += 2)
		bytes.push(parseInt(text.substring(i, i + 2), 16));

	/* Fixed-width fields are zero padded after their content. */
	while (bytes.length && bytes[bytes.length - 1] === 0)
		bytes.pop();

	if (!bytes.length || bytes.some(function(byte) {
		return byte < 0x20 || byte > 0x7e;
	}))
		return null;

	return String.fromCharCode.apply(null, bytes);
}

function serialRow(item) {
	var value = item.boardSerial;
	var active = String(item.activeSerial || '').trim();

	return [
		listRow(_('Configured PON SN'), value ? notedValue(value, _('factory identity')) :
			_('Unknown')),
		listRow(_('Active PON SN (hex)'), /^[0-9a-fA-F]{16}$/.test(active) ?
			serialToHex(active) : (active === 'none' ? _('Not configured') : _('Unknown')))
	];
}

function rtlFlag(value) {
	return value === true || value === 1 || value === '1';
}

function rtlNumber(value) {
	var number = Number(value);

	return value == null || value === '' || !isFinite(number) ? null : number;
}

function rtlSigned16(value) {
	var number = rtlNumber(value);

	if (number == null)
		return null;
	return number > 32767 ? number - 65536 : number;
}

function rtlPowerDbm(raw) {
	var amount = rtlNumber(raw);

	if (amount == null)
		return null;
	if (amount <= 0)
		return -40;
	return 10 * Math.log10(amount * 0.1e-3);
}

function rtlFirstError(pon) {
	var sources = [ pon.service, pon.activation, pon.bosa, pon.serdes,
		pon.mac, pon.mpcp, pon.omci, pon.data_path ];

	for (var i = 0; i < sources.length; i++) {
		var error = rtlNumber((sources[i] || {}).error);
		if (error != null && error !== 0)
			return error;
	}
	return 0;
}

function rtlParseVlans(value) {
	if (value == null)
		return null;
	return String(value).split(',').map(function(item) {
		return item.trim();
	}).filter(function(item) {
		return item !== '' && item !== '-';
	}).map(function(item) {
		var number = Number(item);
		return isFinite(number) ? number : item;
	});
}

function rtlParsePaths(raw) {
	var paths = [];

	String(raw || '').split('\n').forEach(function(line) {
		var fields = {};

		line.trim().split(/\s+/).forEach(function(token) {
			var index = token.indexOf('=');
			if (index > 0)
				fields[token.substring(0, index)] = token.substring(index + 1);
		});
		if (fields.gem == null)
			return;

		var tcont = rtlNumber(fields.tcont);
		paths.push({
			alloc_id: rtlNumber(fields.alloc),
			gem_id: rtlNumber(fields.gem),
			vlan_id: rtlNumber(fields.vlan),
			pbit_mask: fields.pbits != null ? parseInt(fields.pbits, 16) : 0,
			multicast: fields.multicast === '1',
			tcont_index: tcont && tcont > 0 ? tcont : null,
			queue: rtlNumber(fields.queue),
			queue_priority: null,
			upstream_aes: fields.upstream_aes === '1'
		});
	});
	return paths;
}

function rtlMpcpMask(value) {
	var parsed;

	if (value == null || value === '')
		return 0;
	parsed = parseInt(String(value).trim(), 16);
	if (isFinite(parsed))
		return parsed;
	parsed = Number(value);
	return isFinite(parsed) ? parsed : 0;
}

function rtlMpcpState(pon) {
	var mpcp = pon.mpcp || {};

	if (!rtlFlag(mpcp.enabled))
		return 'wait';
	if (rtlMpcpMask(mpcp.registered))
		return 'registered';
	if (rtlMpcpMask(mpcp.waiting))
		return 'registering';
	return 'wait';
}

function rtlOnuId(pon, mode) {
	var activation = pon.activation || {}, mac = pon.mac || {};

	return mode === 'gpon' ? rtlNumber(mac.onu_id) : rtlNumber(activation.omcc_onu_id);
}

function rtlDevices(pon) {
	var devices = {};

	(pon.ports || []).forEach(function(port) {
		var stats = port.statistics || {};

		devices[port.device] = {
			name: port.device,
			mtu: rtlNumber(port.mtu),
			max_mtu: rtlNumber(port.max_mtu),
			qdisc: port.qdisc || null,
			link: {
				carrier: rtlFlag(port.carrier),
				speed: rtlNumber(port.speed)
			},
			stats: {
				rx_bytes: rtlNumber(stats.rx_bytes),
				tx_bytes: rtlNumber(stats.tx_bytes),
				rx_dropped: rtlNumber(stats.rx_dropped),
				tx_dropped: rtlNumber(stats.tx_dropped)
			}
		};
	});
	return devices;
}

function rtlLineItem(pon, config, activeSerial) {
	var serdes = pon.serdes || {};
	var mac = pon.mac || {};
	var optical = pon.optical || {};
	var transceiver = pon.transceiver || {};
	var bosa = pon.bosa || {};
	var dataPath = pon.data_path || {};
	var activation = pon.activation || {};
	var mpcp = pon.mpcp || {};
	var omci = pon.omci || {};
	var fe = pon.fe || {};
	var mode = serdes.mode && serdes.mode !== 'unknown' ? serdes.mode : '';
	var configuredMode = (config && config.mode) || '';
	var epon = isEponMode(mode);
	var enabled = !(pon.service && pon.service.enabled === '0') && serdes.configured !== '0';
	var rxLos = rtlFlag(optical.rx_los) || rtlFlag(serdes.rx_los);
	var errors = rtlFirstError(pon);
	var mpcpState = epon ? rtlMpcpState(pon) : null;
	var lifecycle;
	var frontend, registration, datapath, counters;
	var tempRaw = rtlNumber(transceiver.temperature_raw);
	var voltRaw = rtlNumber(transceiver.voltage_raw);
	var biasRaw = rtlNumber(transceiver.bias_raw);
	var moduleError = rtlNumber(bosa.error) > 0 || rtlFlag(optical.module_absent);

	if (!enabled)
		lifecycle = 'stopped';
	else if (errors)
		lifecycle = 'error';
	else if (rxLos || rtlFlag(optical.module_absent))
		lifecycle = 'wait-optical-signal';
	else if (epon ? mpcpState === 'registered' : mac.activation === 'O5')
		lifecycle = 'operational';
	else if (!rtlFlag(serdes.rx_clock))
		lifecycle = 'wait-line-sync';
	else if (epon || rtlFlag(mac.prepared))
		lifecycle = 'protocol-activating';
	else
		lifecycle = 'wait-line-sync';

	frontend = {
		error: moduleError ? 1 : null,
		temperature_celsius: tempRaw != null ? rtlSigned16(tempRaw) / 256 : null,
		voltage_volts: voltRaw != null ? voltRaw * 100e-6 : null,
		tx_bias_ma: biasRaw != null ? biasRaw * 2e-3 : null,
		rx_power_dbm: rtlPowerDbm(transceiver.rx_power_raw),
		tx_power_dbm: rtlPowerDbm(transceiver.tx_power_raw),
		calibration: bosa.configured === '0' ? 'missing' : (moduleError ? 'invalid' : 'ready'),
		tx_gate_enabled: optical.tx_disabled != null ? !rtlFlag(optical.tx_disabled) : null
	};

	registration = {
		serial_configured: !!(pon.identity && pon.identity.serial_number),
		upstream_tx_armed: !rtlFlag(optical.tx_disabled) && !rtlFlag(optical.tx_fault) &&
			(epon ? mpcpState === 'registered' : mac.activation === 'O5')
	};
	if (epon) {
		var ports = Array.isArray(pon.oam_ports) ? pon.oam_ports : [];
		var registeredPort = ports.filter(function(port) {
			return port && port.live && port.registered;
		})[0] || null;
		var mask = rtlMpcpMask(mpcp.registered);

		registration.mpcp_state = mpcpState;
		registration.llid_valid = !!(registeredPort || mask);
		registration.llid = registeredPort && registeredPort.llid != null ?
			registeredPort.llid : null;
	} else {
		var onuId = rtlOnuId(pon, mode);

		registration.onu_state = mac.activation || null;
		registration.onu_id_valid = onuId != null;
		registration.onu_id = onuId;
	}

	datapath = {
		data_path_configured: rtlFlag(dataPath.configured),
		service_ready: enabled && !errors && rtlFlag(dataPath.configured) &&
			(epon ? mpcpState === 'registered' : mac.activation === 'O5')
	};

	var ponPort = (pon.ports || []).filter(function(port) {
		return port.device === 'pon0';
	})[0] || {};
	var stats = ponPort.statistics || {};

	counters = {
		activation_irq_count: rtlNumber(activation.irq_count),
		deactivations: rtlNumber(activation.deactivations),
		mac_resets: rtlNumber(activation.mac_resets),
		reset_reason: rtlNumber(activation.reset_reason),
		omci_rx: rtlNumber(omci.rx),
		omci_tx: rtlNumber(omci.tx),
		mac_rx: rtlNumber(mac.rx),
		mac_tx: rtlNumber(mac.tx),
		fe_flows: rtlNumber(fe.flows),
		fe_installs: rtlNumber(fe.installs),
		fe_deletes: rtlNumber(fe.deletes),
		pon_rx_bytes: stats.rx_bytes != null ? formatByteCount(stats.rx_bytes) : null,
		pon_tx_bytes: stats.tx_bytes != null ? formatByteCount(stats.tx_bytes) : null,
		mpcp_attempts: rtlNumber(mpcp.attempts),
		mpcp_events: rtlNumber(mpcp.events),
		mpcp_frames: rtlNumber(mpcp.frames),
		mpcp_nacks: rtlNumber(mpcp.nacks),
		mpcp_irq_count: rtlNumber(mpcp.irq_count),
		mpcp_registered_mask: mpcp.registered != null ? String(mpcp.registered) : null,
		mpcp_waiting_mask: mpcp.waiting != null ? String(mpcp.waiting) : null
	};

	return {
		section: {
			'.name': 'pon',
			device: 'pon0',
			mode: configuredMode || mode,
			line: 'pon'
		},
		boardSerial: pon.factory_identity && pon.factory_identity.factory ?
			pon.factory_identity.factory.serial_number : null,
		activeSerial: activeSerial || (pon.identity && pon.identity.serial_number) || null,
		line: {
			lifecycle: lifecycle,
			optical_signal: enabled && !rxLos,
			configured_mode: configuredMode || mode,
			active_mode: mode || 'none',
			mode_pending: !!(configuredMode && mode && configuredMode !== mode),
			pcs_profile_valid: !!mode && serdes.configured !== '0',
			pcs_profile: mode,
			rx_active: serdes.rx_clock != null ? rtlFlag(serdes.rx_clock) : !rxLos,
			pcs_sync: epon ? rtlFlag(serdes.mpcp_clock) : null,
			phy_ready: epon ? null : rtlFlag(mac.prepared),
			xgtc_sync: epon ? null : (mac.activation === 'O5' ? 'in-sync' :
				(rtlFlag(serdes.rx_clock) ? 'pre-sync' : 'hunt')),
			last_start_error: errors
		},
		frontend: frontend,
		registration: registration,
		datapath: datapath,
		counters: counters
	};
}

function rtlOmciValues(pon, config) {
	var omci = pon.omci || {};
	var dataPath = pon.data_path || {};
	var paths = rtlParsePaths(pon.data_path_raw);
	var unicast = paths.filter(function(path) { return !path.multicast; })[0] || null;
	var live = rtlFlag(omci.live) && !(rtlNumber(omci.error) > 0);
	var auth = rtlNumber(omci.auth);
	var lastAuth = rtlNumber(omci.last_auth);
	var authMeaning = 'not-requested';
	var backendState = 'waiting-for-gem';
	var values;

	if (auth === 1)
		authMeaning = 'accepted';
	else if (auth === 2)
		authMeaning = 'loid-not-found';
	else if (auth === 3)
		authMeaning = 'password-mismatch';
	else if (auth === 4)
		authMeaning = 'loid-conflict';
	else if (auth != null && auth > 4)
		authMeaning = 'reserved-status';

	if (!rtlFlag(pon.service && pon.service.enabled) ||
	    (pon.serdes && pon.serdes.configured === '0'))
		backendState = 'inactive';
	else if (rtlNumber(dataPath.error) > 0)
		backendState = 'apply-failed';
	else if (rtlFlag(dataPath.configured))
		backendState = 'applied';

	values = {
		channel_available: live,
		olt_vendor_id: omci.olt_vendor && omci.olt_vendor !== '-' ? omci.olt_vendor : null,
		olt_equipment_id: omci.olt_equipment && omci.olt_equipment !== '-' ?
			omci.olt_equipment : null,
		olt_version: omci.olt_version && omci.olt_version !== '-' ? omci.olt_version : null,
		auth_mode: 'loid',
		loid_configured: !!(config && config.loid && String(config.loid).trim()),
		loid: config && config.loid ? config.loid : '',
		ctc_loid_advertised: live,
		authentication_status: auth,
		authentication_meaning: authMeaning,
		backend_state: backendState,
		active_alloc_id: unicast ? unicast.alloc_id : null,
		active_gem_id: unicast ? unicast.gem_id : null,
		vlan_ids: rtlParseVlans(omci.vlans) || [],
		multicast_vlan_ids: rtlParseVlans(omci.multicast_vlans) || [],
		igmp_upstream_vlan_ids: rtlParseVlans(omci.igmp_vlans) || [],
		enhanced_security: !(config && config.disable_enhanced_security === '1'),
		rx_messages: rtlNumber(omci.rx),
		parse_errors: rtlNumber(omci.invalid),
		data_path_candidates: paths
	};
	if (auth != null && auth > 1)
		values.authentication_failure = auth;
	if (lastAuth != null && lastAuth > 1)
		values.last_authentication_failure = lastAuth;
	return values;
}

function rtlOamValues(pon, config) {
	var ports = Array.isArray(pon.oam_ports) ? pon.oam_ports.filter(function(port) {
		return port && typeof port === 'object';
	}) : [];
	var first = ports[0] || {};
	var discoveryState = 'passive-wait';
	var authState = 'not-requested';
	var anyAccepted = false, anyRejected = false, anyPending = false;
	var authFailure = null, lastFailure = null;
	var rx = 0, tx = 0, parseErrors = 0;
	var loid = (config && config.loid) || '';
	var adapted, values;

	if (ports.some(function(port) { return port.discovery_state === 'evaluating'; }))
		discoveryState = 'version-offered';
	if (ports.some(function(port) {
		return port.discovery_stable === true || port.discovery_state === 'stable';
	}))
		discoveryState = 'operational';

	adapted = ports.map(function(port) {
		var copy = Object.assign({}, port);

		copy.discovery_state = port.discovery_state === 'stable' ? 'operational' :
			(port.discovery_state === 'evaluating' ? 'version-offered' : 'passive-wait');
		if (copy.auth_state === 'waiting' || copy.auth_state === 'challenge') {
			copy.auth_state = 'pending';
			anyPending = true;
		} else if (copy.auth_state === 'accepted') {
			anyAccepted = true;
		} else if (copy.auth_state === 'rejected') {
			anyRejected = true;
		} else if (copy.auth_state != null) {
			copy.auth_state = 'not-requested';
		}

		var failure = rtlNumber(port.auth_failure);
		var previous = rtlNumber(port.last_auth_failure);

		if (failure != null && failure > 0) {
			if (authFailure == null)
				authFailure = failure;
			if (lastFailure == null)
				lastFailure = previous != null && previous > 0 ? previous : failure;
		} else if (previous != null && previous > 0 && lastFailure == null) {
			lastFailure = previous;
		}
		rx += rtlNumber(port.rx_frames) || 0;
		tx += rtlNumber(port.tx_frames) || 0;
		parseErrors += rtlNumber(port.receive_errors) || 0;
		return copy;
	});

	if (anyRejected)
		authState = 'rejected';
	else if (anyAccepted)
		authState = 'accepted';
	else if (anyPending)
		authState = 'pending';

	values = {
		operator: first.mode === 'ieee' ? 'ieee' : 'ctc',
		channel_available: ports.length ? ports.some(function(port) {
			return port.live && port.registered;
		}) : null,
		ieee_discovery_completed: ports.length ? ports.some(function(port) {
			return port.discovery_stable === true || port.discovery_state === 'stable';
		}) : null,
		ctc_discovery_state: discoveryState,
		ctc_version: first.extension_selected ? rtlNumber(first.extension_version) : null,
		authentication_status: ports.length ? authState : null,
		loid_configured: ports.some(function(port) { return port.loid_configured === true; }) ||
			!!String(loid).trim(),
		loid: loid,
		rx_messages: rx,
		tx_messages: tx,
		parse_errors: parseErrors,
		llids: adapted
	};
	if (authFailure != null)
		values.authentication_failure = authFailure;
	if (lastFailure != null)
		values.last_authentication_failure = lastFailure;
	return values;
}

function loadStatus() {
	var config = uci.sections('pon', 'pon')[0] || {};

	return callStatus().then(function(pon) {
		var lineItem, mode, epon, data;

		if (!pon || typeof pon !== 'object')
			throw new Error('status');
		mode = pon.serdes && pon.serdes.mode && pon.serdes.mode !== 'unknown' ?
			pon.serdes.mode : (config.mode || '');
		epon = isEponMode(mode);
		lineItem = rtlLineItem(pon, config,
			pon.identity && pon.identity.serial_number);
		data = {
			lines: [ lineItem ],
			omci: [],
			oam: [],
			devices: rtlDevices(pon),
			devicesError: !Array.isArray(pon.ports)
		};
		if (epon) {
			data.oam.push({
				section: { line: 'pon', '.name': 'pon-oam' },
				values: rtlOamValues(pon, config),
				error: null
			});
		} else {
			data.omci.push({
				section: { line: 'pon', '.name': 'pon-omci' },
				values: rtlOmciValues(pon, config),
				error: null
			});
		}
		return data;
	}).catch(function() {
		return {
			lines: [{
				section: { '.name': 'pon', device: 'pon0',
					mode: (config && config.mode) || '' },
				line: {},
				error: _('Unable to read PON status')
			}],
			omci: [], oam: [], devices: {}, devicesError: true
		};
	});
}

function stateLabel(severity, text) {
	if (!severity)
		return E('span', { 'class': 'onu-state' }, text);

	return E('span', { 'class': 'onu-state' }, [
		E('span', { 'class': 'onu-dot', 'data-state': severity, 'aria-hidden': 'true' }),
		text
	]);
}

function badge(text) {
	return E('span', { 'class': 'ifacebadge' }, text);
}

/*
 * A value with a short qualifier behind it. The value stays the row's answer
 * and the qualifier only explains it, so the row still reads correctly when
 * the note is skipped.
 */
function notedValue(text, note) {
	if (!note)
		return text;

	return E('span', {}, [
		text,
		E('span', { 'class': 'onu-note' }, note)
	]);
}

function tileValue(value) {
	if (value == null || value === '')
		return _('Unknown');
	if (typeof value === 'object')
		return value;
	return String(value);
}

function metricTile(label, value, severity, hint, footer) {
	var attrs = { 'class': 'onu-tile' };
	var reading = stateLabel(severity, tileValue(value));

	/* The tile carries the state so its edge can be tinted without a second
	   class; the dot stays decorative and the title spells the state out. */
	if (severity)
		attrs['data-state'] = severity;
	if (hint)
		attrs.title = hint;

	return E('dl', attrs, [
		E('dt', {}, label),
		E('dd', {}, footer ? [ reading, footer ] : reading)
	]);
}

function metricGrid(tiles) {
	return E('div', { 'class': 'onu-grid' }, tiles);
}

/* One label/value pair of a detail list. */
/*
 * A communication fault is not a reading. It gets its own banner above the
 * grid, so the tiles keep answering "what is the value" and never have to
 * double as an error message.
 */
function errorBanner(text) {
	return E('div', { 'class': 'onu-error-banner' }, [
		E('strong', {}, _('Read failed')),
		': ',
		text
	]);
}

/*
 * While the optical module does not answer, the power readings show a neutral
 * placeholder instead of a red "reading": the red belongs to the banner, not
 * to a number that does not exist.
 */
function readingTile(label, frontend, field, unit, severity) {
	if (frontend.error)
		return metricTile(label, '—');

	return metricTile(label, frontendReading(frontend, field, unit),
		severity, measurementHint(frontend, field, severity));
}

function listRow(label, value, severity) {
	return [
		E('dt', {}, label),
		E('dd', {}, stateLabel(severity, tileValue(value)))
	];
}

function listNodes(rows) {
	var nodes = [];

	rows.forEach(function(row) {
		nodes.push(row[0], row[1]);
	});

	return nodes;
}

/*
 * Line details and counters are label/value rows, not more tiles. A dozen
 * boxed tiles of short values read as a spreadsheet; rows keep the eye on the
 * values, give long strings room to wrap and let figures share a column start.
 */
function detailList(rows, flags) {
	var classes = [ 'onu-list' ];

	if (flags && flags.split)
		classes.push('onu-list--split');
	if (flags && flags.numeric)
		classes.push('onu-list--numeric');

	return E('dl', { 'class': classes.join(' ') }, listNodes(rows));
}

function detailGroup(group) {
	var list = detailList(group.rows, group);

	if (!group.title)
		return list;

	return E('div', {}, [
		E('h4', { 'class': 'onu-subhead' }, group.title),
		list
	]);
}

function detailFold(title, groups, instance, count) {
	if (count == null)
		count = groups.reduce(function(total, group) {
			return total + group.rows.length;
		}, 0);

	return E('details', { 'class': 'onu-fold', 'data-onu-details': instance }, [
		E('summary', { 'data-onu-focus': instance }, [
			title,
			E('span', { 'class': 'onu-count' }, String(count))
		]),
		E('div', { 'class': 'onu-fold-body' }, groups.map(detailGroup))
	]);
}

function cardHeader(title, tags, icon) {
	return E('h3', icon ? { 'data-onu-icon': icon } : {}, [
		title,
		/* Argon floats .pull-right, so the tags stay on the header row. */
		E('span', { 'class': 'pull-right onu-tags' }, tags)
	]);
}

function modeRows(mode) {
	return [
		listRow(_('Current line mode'), modeLabel(mode.active)),
		listRow(_('Configured line mode'), modeLabel(mode.configured)),
		listRow(_('Configuration state'), mode.pending ? _('System reboot required') :
			(!mode.active ? _('Line stopped') : _('Applied')),
			mode.pending ? 'pending' : '')
	];
}

/*
 * The module's supply rail and the laser bias current are read from the same
 * optical-module page and answer one question together — whether the module is
 * powered and driven within spec — so they share a row instead of taking two.
 * They share the optical-module detail group rather than occupying tiles.
 */
function moduleSupplyRow(frontend) {
	var label = _('Module supply voltage / bias current');
	var readings = [];

	if (frontend.error)
		return listRow(label, _('Read failed'), 'error');

	[ [ 'voltage_volts', 'V' ], [ 'tx_bias_ma', 'mA' ] ].forEach(function(reading) {
		if (frontend[reading[0]] != null && frontend[reading[0]] !== '' &&
		    isFinite(Number(frontend[reading[0]])))
			readings.push(Number(frontend[reading[0]]).toFixed(2) + ' ' + reading[1]);
	});

	/* One LTR atom for the whole pair: under RTL the bidi algorithm otherwise
	   turns "3.30 V / 12.40 mA" into "V / 12.40 mA 3.30". */
	return listRow(label, readings.length
		? [ E('span', { 'class': 'onu-reading' }, readings.join(' / ')) ]
		: _('Not supported'));
}

/* Hardware readings and calibration share one group in both PON families. */
function frontendRows(frontend, line) {
	var rows = [
		listRow(_('Optical frontend temperature'),
			frontendReading(frontend, 'temperature_celsius', '°C'), temperatureSeverity(frontend)),
		moduleSupplyRow(frontend),
		listRow(_('Calibration state'), ({
			ready: _('Loaded'), missing: _('Missing'), invalid: _('Invalid format'),
			'not-required': _('Not required'), unknown: _('Unknown')
		})[frontend.calibration] || _('Unknown'),
			frontend.calibration === 'ready' ? 'ok' :
			(frontend.calibration === 'missing' || frontend.calibration === 'invalid' ?
				'error' : '')),
		listRow(_('Frontend TX gate enabled'), frontend.error ?
			_('Read failed') : displayBoolean(frontend.tx_gate_enabled),
			frontend.error ? 'error' : lineBooleanSeverity(frontend.tx_gate_enabled, line))
	];
	if (frontend.error)
		rows.push(listRow(_('Optical module read error'), frontend.error, 'error'));
	return rows;
}

function serviceState(line, registration, datapath, epon) {
	var severity = booleanSeverity(datapath.service_ready);
	var registered = epon ? registration.mpcp_state === 'registered' : registration.onu_state === 'O5';
	var registrationSeverity = epon ? mpcpSeverity(registration.mpcp_state) :
		onuStateSeverity(registration.onu_state);
	if (severity === 'ok')
		return [ 'ok', _('Ready') ];
	if (!severity)
		return [ '', _('Unknown') ];
	if (line.lifecycle === 'stopped')
		return [ '', _('Line stopped') ];
	if (line.lifecycle === 'error' || registrationSeverity === 'error')
		return [ 'error', _('Not ready') ];
	return [ 'pending', registered ? _('Waiting for service configuration') :
		(registrationSeverity ? _('Waiting for registration') : _('Not ready')) ];
}

function assignedIdentifier(valid, value) {
	if (valid === false)
		return _('Not assigned');
	return valid === true && value != null ? E('var', {}, String(value)) : _('Unknown');
}

function renderLine(item) {
	var line = item.line || {};
	var frontend = item.frontend || {};
	var registration = item.registration || {};
	var counters = item.counters || {};
	var datapath = item.datapath || {};
	var mode = getLineModes(item);
	var epon = isEponMode(mode.shown);
	var title = _('PON');
	var tags, tiles, rows, groups, identity, service;
	var rxSeverity, txSeverity, upstreamSeverity;

	if (item.error)
		return { mode: mode.shown, nodes: [ E('div', { 'class': 'cbi-section' }, [
			E('h3', { 'data-onu-icon': 'radio-tower' }, title),
			errorBanner(item.error)
		]) ] };

	rxSeverity = opticalSeverity(frontend, line, 'rx_power_dbm', 'rx');
	txSeverity = opticalSeverity(frontend, line, 'tx_power_dbm', 'tx');
	upstreamSeverity = booleanSeverity(registration.upstream_tx_armed);
	service = serviceState(line, registration, datapath, epon);

	tags = [
		badge(modeLabel(mode.shown)),
		stateLabel(lifecycleSeverity(line.lifecycle), displayLifecycle(line.lifecycle))
	];

	tiles = [
		metricTile(_('Optical signal detected'), displayBoolean(line.optical_signal),
			lineBooleanSeverity(line.optical_signal, line)),
		metricTile(epon ? _('MPCP state') : _('ONU state'), epon ?
			displayMpcpState(registration.mpcp_state) : displayOnuState(registration.onu_state),
			line.lifecycle === 'stopped' ? '' : (epon ?
				mpcpSeverity(registration.mpcp_state) : onuStateSeverity(registration.onu_state))),
		metricTile(_('Service state'), service[1], service[0]),
		readingTile(_('Receive optical power'), frontend,
			'rx_power_dbm', 'dBm', rxSeverity),
		readingTile(_('Transmit optical power'), frontend,
			'tx_power_dbm', 'dBm', txSeverity),
		metricTile(_('Upstream transmitter'), upstreamSeverity ?
			(upstreamSeverity === 'ok' ? _('Ready') : _('Not ready')) : _('Unknown'),
			lineBooleanSeverity(registration.upstream_tx_armed, line))
	];

	rows = modeRows(mode).concat([
		listRow(_('Line state'), displayLifecycle(line.lifecycle), lifecycleSeverity(line.lifecycle)),
		listRow(_('PCS profile'), line.pcs_profile_valid === true ?
			modeLabel(line.pcs_profile) : (line.pcs_profile_valid === false ?
				_('Not configured') : _('Unknown')))
	]);
	groups = [ { title: _('Line configuration'), rows: rows, split: true } ];
	rows = [
		listRow(_('Receiver active'), displayBoolean(line.rx_active),
			lineBooleanSeverity(line.rx_active, line))
	];

	if (epon) {
		rows.push(listRow(_('PCS synchronized'), displayBoolean(line.pcs_sync),
			lineBooleanSeverity(line.pcs_sync, line)));
	} else {
		rows = rows.concat([
			listRow(_('PHY ready'), displayBoolean(line.phy_ready),
				lineBooleanSeverity(line.phy_ready, line)),
			listRow(mode.shown === 'gpon' ? _('GTC state') : _('XGTC state'),
				displaySync(line.xgtc_sync), line.lifecycle === 'stopped' ? '' : syncSeverity(line.xgtc_sync))
		]);
	}
	rows.push(listRow(epon ? _('LLID0 data path configured') : _('Kernel data path configured'),
		displayBoolean(datapath.data_path_configured),
		line.lifecycle !== 'error' && booleanSeverity(datapath.service_ready) === 'error' &&
			booleanSeverity(datapath.data_path_configured) === 'error' ? service[0] :
			lineBooleanSeverity(datapath.data_path_configured, line)));
	groups.push({ title: _('Link readiness'), rows: rows, split: true });

	identity = [ listRow(epon ? _('LLID0') : _('ONU-ID'), epon ?
		assignedIdentifier(registration.llid_valid, registration.llid) :
		assignedIdentifier(registration.onu_id_valid, registration.onu_id)) ]
		.concat(serialRow(item));
	identity.push(listRow(_('SN armed'), displayBoolean(registration.serial_configured),
		registration.serial_configured === true ? 'ok' : ''));
	groups.push({ title: _('Registration identity'), rows: identity, split: true });
	groups.push({ title: _('Link events'), rows: [
		listRow(_('Last start error'), line.last_start_error === 0 ? _('None') : line.last_start_error,
			line.last_start_error ? 'error' : ''),
		listRow(_('Activation IRQ count'), counters.activation_irq_count),
		listRow(_('Deactivations'), counters.deactivations),
		listRow(_('MAC resets'), counters.mac_resets),
		listRow(_('Reset reason'), counters.reset_reason)
	], numeric: true, split: true });
	groups.push(epon ?
		{ title: _('Registration handshake'), rows: [
			listRow(_('Registration attempts'), counters.mpcp_attempts),
			listRow(_('Registration events'), counters.mpcp_events),
			listRow(_('Register frames'), counters.mpcp_frames),
			listRow(_('Register NACKs'), counters.mpcp_nacks),
			listRow(_('MPCP IRQ count'), counters.mpcp_irq_count),
			listRow(_('Registered LLID mask'), counters.mpcp_registered_mask),
			listRow(_('Waiting LLID mask'), counters.mpcp_waiting_mask)
		], numeric: true, split: true } :
		{ title: _('Frame counters'), rows: [
			listRow(_('Downstream OMCI messages'), counters.omci_rx),
			listRow(_('Upstream OMCI messages'), counters.omci_tx),
			listRow(_('MAC RX frames'), counters.mac_rx),
			listRow(_('MAC TX frames'), counters.mac_tx),
			listRow(_('FE active flows'), counters.fe_flows),
			listRow(_('FE installs'), counters.fe_installs),
			listRow(_('FE deletes'), counters.fe_deletes),
			listRow(_('PON RX bytes'), counters.pon_rx_bytes),
			listRow(_('PON TX bytes'), counters.pon_tx_bytes)
		], numeric: true, split: true });
	groups.push({ title: _('Optical frontend'), rows: frontendRows(frontend, line), split: true });

	return { mode: mode.shown, nodes: [
		E('div', { 'class': 'cbi-section' }, [
			cardHeader(title, tags, 'radio-tower'),
			frontend.error ? errorBanner(
				_('The optical module did not answer. Power and temperature readings are unavailable.')) : '',
			metricGrid(tiles),
			detailFold(_('Line details'), groups,
				item.section['.name'] + '-counters')
		])
	] };
}

function renderOmci(item, registration) {
	var values = item.values;
	var title = _('OMCI');
	var authFailure = omciLastAuthFailure(values);

	if (item.error)
		return E('div', { 'class': 'cbi-section' }, [
			E('h3', { 'data-onu-icon': 'settings-2' }, title),
			errorBanner(item.error)
		]);

	/*
	 * Everything on this card is what the line reported: the OMCI MIB or the
	 * PON line itself. Values the operator sets locally belong to the page that
	 * owns them, so nothing is read back from the configuration here.
	 */
	return E('div', { 'class': 'cbi-section' }, [
		cardHeader(title, [
			badge(_('OMCI')),
			stateLabel(booleanSeverity(values.channel_available),
				displayBoolean(values.channel_available))
		], 'settings-2'),
		metricGrid([
			metricTile(_('OMCI channel online'), displayBoolean(values.channel_available),
				booleanSeverity(values.channel_available)),
			metricTile(authenticationLabel(values),
				displayAuthenticationResult(values, registration),
				authenticationResultSeverity(values, registration)),
			metricTile(_('Data path state'), displayBackendState(values.backend_state),
				backendSeverity(values.backend_state)),
			/*
			 * What the line is configured against (authentication mode) and
			 * what the OLT reports about itself (vendor ID, version) stay on
			 * the headline row: an unanswered identity is worth seeing without
			 * opening the fold. The Alloc-ID / GEM-ID the OLT hands out only
			 * exist while the line is up, so they sit in the fold with the
			 * other line-derived values.
			 */
			metricTile(_('Authentication mode'),
				authModeName(values.auth_mode) || _('Not reported'),
				authModeSeverity(values.auth_mode)),
			metricTile(_('OLT vendor ID'), values.olt_vendor_id,
				reportedSeverity(values.olt_vendor_id)),
			metricTile(_('OLT version'), values.olt_version,
				reportedSeverity(values.olt_version))
		]),
		detailFold(_('Protocol details'), [ { title: null, rows: [
			listRow(_('Active Alloc-ID'), values.active_alloc_id),
			listRow(_('Active GEM-ID'), values.active_gem_id),
			credentialRow(values, registration),
			listRow(_('Last authentication failure'), authFailure.value, authFailure.severity),
			listRow(_('OLT equipment ID'), values.olt_equipment_id),
			/* The OLT version is a headline tile now, not a folded row. */
			listRow(_('OMCI VLAN IDs'), displayOmciVlanIds(values)),
			/*
			 * The multicast rows stay OMCI-only: the OLT's own tag action, and
			 * the VLAN it names when it names one. What it does not name is
			 * said out loud instead of being filled in from local config.
			 */
			listRow(_('Multicast downstream VLAN IDs'), displayMulticastVlanIds(values)),
			listRow(_('Multicast downstream tag action'), displayMulticastTagAction(values)),
			listRow(_('IGMP upstream tag action'), displayIgmpTagControl(values)),
			listRow(_('IGMP upstream VLAN IDs'), displayIgmpUpstreamVlanIds(values)),
			listRow(_('OLT broadcast keys'), displayBroadcastKeys(values)),
			listRow(_('Received OMCI messages'), values.rx_messages),
			listRow(_('OMCI parse errors'), values.parse_errors)
		], split: true } ], item.section['.name'] + '-omci')
	]);
}

function oamStage(values) {
	var carrier = booleanSeverity(values.channel_available);
	var ieee = booleanSeverity(values.ieee_discovery_completed);

	if (carrier !== 'ok')
		return carrier ? [ 'pending', _('Waiting for line readiness') ] : [ '', _('Unknown') ];
	if (ieee !== 'ok')
		return ieee ? [ 'pending', _('Waiting for IEEE OAM discovery') ] : [ '', _('Unknown') ];
	if (values.operator !== 'ctc')
		return [ 'ok', _('Operational') ];
	if (values.ctc_discovery_state !== 'operational')
		return [ ctcSeverity(values.ctc_discovery_state), displayCtcDiscovery(values.ctc_discovery_state) ];
	return [ authenticationSeverity(values.authentication_status),
		displayAuthentication(values.authentication_status) ];
}

function displayVlanIds(values) {
	if (Array.isArray(values.vlan_ids) && values.vlan_ids.length)
		return values.vlan_ids.join(', ');
	return values.vlan_mode == null ? _('Not provisioned') : _('No explicit VLAN IDs');
}

function renderOam(item, registration) {
	var values = item.values;
	var title = _('EPON OAM');
	var ctc = values.operator === 'ctc';
	var tiles, rows, groups, tags, stage;
	var instance = item.section['.name'] + '-oam';
	var carrier = booleanSeverity(values.channel_available);
	var ieee = booleanSeverity(values.ieee_discovery_completed);
	var authFailure = oamLastAuthFailure(values);
	var sessions = oamSessions(values, registration);

	if (item.error)
		return E('div', { 'class': 'cbi-section' }, [
			E('h3', { 'data-onu-icon': 'settings-2' }, title),
			errorBanner(item.error)
		]);

	stage = oamStage(values);
	tags = [ badge(ctc ? _('CTC (China Telecom)') : _('IEEE 802.3ah')),
		stateLabel(stage[0], stage[1]) ];

	tiles = [
		metricTile(_('OAM carrier state'), carrier === 'ok' ? _('Ready') :
			(carrier ? _('Not ready') : _('Unknown')), carrier ?
			(carrier === 'ok' ? 'ok' : 'pending') : ''),
		metricTile(_('IEEE OAM discovery'), ieee === 'ok' ? _('Completed') :
			(ieee ? (carrier === 'ok' ? _('Waiting for discovery') :
				_('Waiting for line readiness')) : _('Unknown')),
			ieee ? (ieee === 'ok' ? 'ok' : 'pending') : ''),
		metricTile(_('CTC discovery'), ctc ?
			displayCtcDiscovery(values.ctc_discovery_state) : _('Not applicable'),
			ctc ? ctcSeverity(values.ctc_discovery_state) : ''),
		metricTile(_('LOID authentication'), ctc ?
			displayAuthentication(values.authentication_status) : _('Not applicable'),
			ctc ? authenticationSeverity(values.authentication_status) : ''),
		metricTile(_('Negotiated CTC version'), ctc ? (values.ctc_version == null ?
			_('Not negotiated') : '0x' + Number(values.ctc_version).toString(16)) :
			_('Not applicable'), ctc ? (values.ctc_version == null ? 'pending' : 'ok') : ''),
		metricTile(_('OAM messages RX / TX'), _('%s / %s').format(
			values.rx_messages == null ? '—' : values.rx_messages,
			values.tx_messages == null ? '—' : values.tx_messages))
	];

	rows = [
		listRow(_('Configured OAM profile'), ctc ?
			_('CTC (China Telecom)') : _('IEEE 802.3ah')),
		/* This is the credential actually presented by the OAM agent. */
		listRow(_('LOID configured locally'),
			(values.loid === undefined) ? displayBoolean(values.loid_configured) :
				(values.loid ? values.loid : _('Not configured')),
			values.loid_configured ? 'ok' : ''),
		listRow(_('Last authentication failure'), authFailure.value, authFailure.severity)
	];
	if (ctc && (values.vlan_object !== undefined || values.vlan_mode !== undefined ||
	    Array.isArray(values.vlan_ids))) {
		rows.push(listRow(_('Last CTC VLAN object'), values.vlan_object == null ?
			_('Not provisioned') : values.vlan_object));
		rows.push(listRow(_('Last CTC VLAN mode'), displayVlanMode(values.vlan_mode)));
		rows.push(listRow(_('CTC VLAN IDs'), displayVlanIds(values)));
	}
	rows.push(listRow(_('OAM parse errors'), values.parse_errors));
	groups = [ { title: null, rows: rows, split: true } ];
	sessions.forEach(function(session, index) {
		groups.push({
			title: oamSessionTitle(session, registration, index),
			rows: oamSessionRows(session, values),
			split: true
		});
	});
	return E('div', { 'class': 'cbi-section' }, [
		cardHeader(title, tags, 'settings-2'),
		metricGrid(tiles),
		detailFold(_('Protocol details'), groups, instance)
	]);
}

function physicalPortNames(lines, devices) {
	var names = [];
	var seen = Object.create(null);

	function add(name) {
		if (name && !seen[name]) {
			seen[name] = true;
			names.push(name);
		}
	}

	lines.forEach(function(item) {
		add(item.section && item.section.device);
	});
	Object.keys(devices || {}).filter(function(name) {
		return /^lan\d+$/.test(name);
	}).sort(function(left, right) {
		return Number(left.slice(3)) - Number(right.slice(3));
	}).forEach(add);
	return names;
}

function gemChannelTiles(omci, showLine) {
	var tiles = [];

	omci.forEach(function(item) {
		var values = item.values || {};
		var candidates = values.data_path_candidates;

		if (item.error || !Array.isArray(candidates))
			return;
		candidates.forEach(function(candidate) {
			var multicast = candidate.multicast;
			var alloc = multicast || Number(candidate.alloc_id) === 65535 ? '—' : candidate.alloc_id;
			var tcont = displayPathTcont(candidate);
			var queue = displayPathQueue(candidate);
			var aes = displayPathUpstreamAes(candidate, multicast);
			var title = 'GEM ' + candidate.gem_id;
			var metaParts = [ _('Alloc %s').format(alloc) ];
			var meta, hint, footer, detail;

			if (tcont != null)
				metaParts.push(_('T-CONT %s').format(tcont));
			metaParts.push(_('P-bit %s').format(displayPathPbit(candidate.pbit_mask)));
			meta = metaParts.join(' · ');
			hint = _('Alloc-ID / T-CONT') + ': ' + displayPathAlloc(candidate) +
				(tcont != null ? ' · ' + _('T-CONT') + ': ' + tcont : '') + ' · ' +
				_('P-bit mask') + ': ' + displayPathPbit(candidate.pbit_mask) + ' · ' +
				_('Queue') + ': ' + queue +
				(candidate.queue_priority != null
					? ' (' + _('Priority') + ' ' + candidate.queue_priority + ')' : '') + ' · ' +
				_('Upstream AES') + ': ' + displayPathUpstreamAesLong(candidate, multicast);
			detail = ' · ' + _('Queue %s').format(queue) + ' · ' + aes;

			if (showLine && item.section && item.section.line)
				title += ' · ' + item.section.line;
			if (multicast && Array.isArray(values.igmp_upstream_vlan_ids) &&
			    values.igmp_upstream_vlan_ids.length > 0) {
				detail += ' · IGMP ' + values.igmp_upstream_vlan_ids.join(', ');
				hint += ' · ' + _('IGMP upstream VLAN') + ': ' +
					values.igmp_upstream_vlan_ids.join(', ');
			}
			footer = [ multicast ? _('Multicast') : _('Unicast'),
				E('span', { 'class': 'onu-tile-meta' }, detail) ];
			tiles.push(metricTile(
				[ title, E('span', { 'class': 'onu-tile-meta' }, meta) ],
				'VLAN ' + displayPathVlan(candidate),
				'ok', hint,
				E('span', {}, footer)));
		});
	});
	return tiles;
}

function gemChannelsNote(data) {
	if ((data.lines || []).length > 0 && data.lines.every(function(item) {
		return isEponMode(getLineModes(item).shown);
	}))
		return _('EPON uses LLIDs instead of GEM.');
	return _('No OLT-provisioned GEM service channels to display yet.');
}

function renderPhysicalPorts(data) {
	var devices = data.devices || {};
	var names = physicalPortNames(data.lines || [], devices);
	var tiles = [];
	var body = [];
	var tags = [];

	names.forEach(function(name) {
		var dev = devices[name] || null;
		var present = !!dev;
		var stats = (dev && dev.stats) || {};
		var state = portState(dev, present);
		var speed = portLinkSpeed(dev);
		var value = state.text + (speed ? ' · ' + speed : '');
		var hint = present ? _('MTU / Queue') + ': ' + formatPortMtu(dev) : null;
		var label = [ name ];
		var footer = null;

		if (present) {
			label.push(E('span', { 'class': 'onu-tile-meta' },
				'RX ' + formatByteCount(stats.rx_bytes) + ' / TX ' + formatByteCount(stats.tx_bytes)));
			footer = E('span', { 'class': 'onu-tile-meta' },
				_('Drop %s').format(displayCounter(stats.rx_dropped) + '/' + displayCounter(stats.tx_dropped)));
		}
		tiles.push(metricTile(label, value, state.severity, hint, footer));
	});

	if (names.length)
		tags.push(badge(_('%d ports').format(names.length)));
	if (data.devicesError)
		body.push(E('p', {}, _('Unable to read physical port status.')));
	else if (!names.length)
		body.push(E('p', {}, _('No physical ports are available.')));
	else
		body.push(metricGrid(tiles));

	return E('div', { 'class': 'cbi-section' }, [
		cardHeader(_('Physical ports & cumulative traffic'), tags, 'route')
	].concat(body));
}

function renderGemChannels(data) {
	var omci = data.omci || [];
	var tiles = gemChannelTiles(omci, omci.length > 1);
	var tags = [];

	if (tiles.length)
		tags.push(badge(_('%d channels').format(tiles.length)));

	return E('div', { 'class': 'cbi-section' }, [
		cardHeader(_('OLT-provisioned GEM service channels'), tags, 'tag'),
		tiles.length ? metricGrid(tiles) : E('p', {}, gemChannelsNote(data))
	]);
}

function renderStatus(data) {
	var nodes = [];
	var warning = modeBanner(data.lines);
	var activeModes = {};
	var registrations = {};
	if (warning)
		nodes.push(warning);

	data.lines.forEach(function(item) {
		var rendered = renderLine(item);

		activeModes[item.section['.name']] = rendered.mode;
		/* Where a registration-ID authentication ends up, read by the OMCI card. */
		registrations[item.section['.name']] = item.registration || {};
		rendered.nodes.forEach(function(node) { nodes.push(node); });
	});
	data.omci.forEach(function(item) {
		if (!isEponMode(activeModes[item.section.line || '']))
			nodes.push(renderOmci(item, registrations[item.section.line || '']));
	});
	data.oam.forEach(function(item) {
		if (isEponMode(activeModes[item.section.line || '']))
			nodes.push(renderOam(item, registrations[item.section.line || '']));
	});
	if (data.lines.length > 0) {
		nodes.push(renderPhysicalPorts(data));
		nodes.push(renderGemChannels(data));
	}

	if (nodes.length === 0)
		nodes.push(E('p', {}, _('No PON instances are configured.')));
	return nodes;
}

return view.extend({
	load: function() {
		return uci.load('pon').then(loadStatus);
	},

	render: function(data) {
		var container = E('div', { 'id': 'pon-status' }, renderStatus(data));
		/* Kept outside the rebuilt container: the screen reader hears a fault
		 * only when the fault changes, not once every three seconds. */
		var live = E('div', {
			'class': 'visually-hidden', 'role': 'status', 'aria-live': 'polite'
		}, '');
		var lastFault = '';
		var root = E('div', { 'class': 'cbi-map' }, [
			E('h2', { 'data-onu-icon': 'activity' }, _('Status overview')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Live PON line status, optical readings and registration details reported by the ONU.')),
			live,
			container
		]);

		ensureStylesheet();

		poll.add(function() {
			/* This LuCI keeps polling a hidden tab; skip the round entirely. */
			if (document.hidden)
				return Promise.resolve();

			return loadStatus().then(function(status) {
				var opened = Object.create(null);
				var active = document.activeElement;
				var focusKey = (active && container.contains(active))
					? active.getAttribute('data-onu-focus') : null;
				var scrollX = window.scrollX;
				var scrollY = window.scrollY;
				var fault = [];

				/* Polling rebuilds the cards, so keep expanded groups open,
				 * the focus on its summary and the page where it was. */
				container.querySelectorAll('details[data-onu-details]').forEach(function(node) {
					if (node.open)
						opened[node.getAttribute('data-onu-details')] = true;
				});
				dom.content(container, renderStatus(status));
				container.querySelectorAll('details[data-onu-details]').forEach(function(node) {
					node.open = opened[node.getAttribute('data-onu-details')] === true;
				});

				if (focusKey) {
					var target = container.querySelector('summary[data-onu-focus="' + focusKey + '"]');
					if (target) {
						try { target.focus({ preventScroll: true }); }
						catch (e) { target.focus(); }
					}
				}
				window.scrollTo(scrollX, scrollY);

				status.lines.forEach(function(item) {
					if (item.error)
						fault.push(String(item.error));
					else if (item.frontend && item.frontend.error)
						fault.push(_('The optical module did not answer. Power and temperature readings are unavailable.'));
				});
				status.omci.concat(status.oam).forEach(function(item) {
					if (item.error)
						fault.push(String(item.error));
				});

				var summary = fault.join(' / ');
				if (summary !== lastFault) {
					live.textContent = summary;
					lastFault = summary;
				}
			});
		}, 3);
		return root;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
