"""ArduCopter 4.7 parameter adapter, initially exercised only against SITL.

The synchronous apply_to_sitl helper accepts only an isolated simulator link.
Runtime parameter mapping uses the nonblocking envelope verifier. This module
never invents battery thresholds or landing sites.
It cannot produce a flight authorization/verifiedEnvelopeHash by itself.
"""
import math
import struct
import time


class ProfileError(ValueError):
    pass


def canonical_mission_item(item, current):
    """Copter 4.7.1 AP_Mission storage semantics, checked before upload.

    Copter does not store NAV yaw or per-item acceptance radius. Reject yaw
    overrides and require a requested radius to match the fresh FC radius.
    """
    result = dict(item)
    command = item['command']
    if command == 20:
        # AP_Mission stores no parameters or location for NAV_RETURN_TO_LAUNCH.
        result.update(param1=0, param2=0, param3=0, param4=0, x=0, y=0, z=0)
        return result
    if command not in (16, 21, 22):
        return result
    if item['param4'] is not None:
        raise ProfileError('ArduCopter NAV yaw overrides are unsupported; use Autopilot yaw.')
    if item['param3'] != 0:
        raise ProfileError('ArduCopter pass-radius overrides are unsupported.')
    if command == 16:
        if item['param1'] != int(item['param1']):
            raise ProfileError('ArduCopter waypoint hold time must be whole seconds.')
        if item['param2'] != 0:
            radius = current.get('WP_RADIUS_M', current.get('WPNAV_RADIUS', 0) / 100)
            if not math.isfinite(radius) or radius <= 0 or not math.isclose(item['param2'], radius, rel_tol=0, abs_tol=1e-5):
                raise ProfileError('ArduCopter acceptance radius must match the fresh FC waypoint radius; per-item overrides are unsupported.')
    elif item['param2'] != 0:
        raise ProfileError('Takeoff/LAND acceptance-radius overrides are unsupported.')
    result['param2'] = 0
    # LAND returns a plane-only direction placeholder; this is not Copter yaw.
    result['param4'] = 1 if command == 21 else 0
    def f32(value):
        return struct.unpack('<f', struct.pack('<f', value))[0]
    result['z'] = f32(int(f32(f32(item['z']) * 100)) / 100)
    return result


def _parse_firmware_version(version_str):
    if not isinstance(version_str, str):
        return None
    parts = version_str.strip().split('.')
    if len(parts) < 2:
        return None
    try:
        return (int(parts[0]), int(parts[1]), int(parts[2]) if len(parts) > 2 else 0)
    except ValueError:
        return None


def _use_legacy_cm_params(current, firmware_version=None):
    parsed = _parse_firmware_version(firmware_version)
    if parsed is not None:
        return (4, 3, 0) <= parsed < (4, 7, 0)
    if isinstance(current, dict):
        has_legacy = any(k in current for k in ('WPNAV_SPEED', 'WPNAV_SPEED_UP', 'WPNAV_SPEED_DN', 'LAND_SPEED'))
        has_metric = any(k in current for k in ('WP_SPD', 'WP_SPD_UP', 'WP_SPD_DN', 'LAND_SPD_MS'))
        return has_legacy and not has_metric
    return False


def parameter_targets(envelope, current, firmware_version=None):
    """Convert approved multicopter policy to ArduCopter 4.3-4.8 native units."""
    if envelope.get('fcParameterVerificationRequired') is not True:
        raise ProfileError('Envelope must explicitly require FC verification.')
    limits = envelope.get('limits') or {}
    if limits.get('policyVersion') not in ('multicopter-envelope-v1', 'multicopter-envelope-v2'):
        raise ProfileError('Unsupported policy version.')
    def number(value, name, minimum, maximum):
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not minimum <= value <= maximum:
            raise ProfileError(f'{name} is outside the approved profile.')
        return float(value)
    v2 = limits['policyVersion'] == 'multicopter-envelope-v2'
    horizontal_cap, climb_cap, descent_cap, landing_cap = (15, 8, 6, 1.5) if v2 else (5, 1.5, 1, .7)
    cruise = number(envelope.get('cruiseSpeedMetersPerSecond'), 'cruise', .5, horizontal_cap)
    maximum = number(envelope.get('maxSpeedMetersPerSecond'), 'maximum speed', cruise, horizontal_cap)
    takeoff = number(limits.get('takeoffSpeedMetersPerSecond'), 'takeoff', 1, climb_cap)
    climb = number(limits.get('climbSpeedMetersPerSecond'), 'climb', takeoff, climb_cap)
    descent = number(limits.get('descentSpeedMetersPerSecond'), 'descent', .6, descent_cap)
    landing = number(limits.get('landingSpeedMetersPerSecond'), 'landing', .6, min(landing_cap, descent))
    ceiling = number(limits.get('maxAltitudeMeters'), 'altitude ceiling', 10.1, 30)
    legacy = _use_legacy_cm_params(current, firmware_version)
    if takeoff != climb:
        climb_param = 'WPNAV_SPEED_UP' if legacy else 'WP_SPD_UP'
        raise ProfileError(f'ArduCopter AUTO takeoff and climb share {climb_param}; use equal limits until phase-specific enforcement is proven.')
    if legacy:
        flight_targets = {
            'WPNAV_SPEED': maximum * 100.0,
            'WPNAV_SPEED_UP': climb * 100.0,
            'WPNAV_SPEED_DN': descent * 100.0,
            'LAND_SPEED': landing * 100.0,
        }
    else:
        flight_targets = {'WP_SPD': maximum, 'WP_SPD_UP': climb, 'WP_SPD_DN': descent,
                          'LAND_SPD_MS': landing}
    # Basic waypoint flight preserves the aircraft's existing recovery configuration.
    # The older, complete recovery adapter remains available by explicit opt-in.
    if envelope.get('configureRecovery') is not True:
        return flight_targets
    profile = limits.get('recoveryEnergyProfile') or {}
    if not isinstance(current, dict):
        raise ProfileError('Fresh ArduCopter parameter snapshot is required.')
    # A calibrated energy model is optional for native RTL; preserve the FC's
    # existing return height only if it already fits the approved envelope.
    current_rtl_alt = current.get('RTL_ALT_M')
    if current_rtl_alt is None and isinstance(current.get('RTL_ALT'), (int, float)):
        current_rtl_alt = current['RTL_ALT'] / 100.0
    rtl_alt = number(profile.get('returnAltitudeMeters', current_rtl_alt), 'RTL altitude', 1, ceiling)
    for name in ('FENCE_TYPE', 'FS_OPTIONS', 'BATT_MONITOR', 'BATT_CAPACITY',
                 'BATT_LOW_VOLT', 'BATT_CRT_VOLT', 'BATT_LOW_MAH', 'BATT_CRT_MAH',
                 'BATT_FS_LOW_ACT', 'BATT_FS_CRT_ACT'):
        if name not in current or not isinstance(current[name], (int, float)) or not math.isfinite(current[name]):
            raise ProfileError(f'Missing FC parameter {name}.')
    if current['BATT_MONITOR'] == 0 or current['BATT_CAPACITY'] <= 0:
        raise ProfileError('Battery monitor/capacity is not configured on FC.')
    if current['BATT_LOW_VOLT'] <= 0 and current['BATT_LOW_MAH'] <= 0:
        raise ProfileError('Low battery threshold must be calibrated before applying flight limits.')
    if current['BATT_CRT_VOLT'] <= 0 and current['BATT_CRT_MAH'] <= 0:
        raise ProfileError('Critical battery threshold must be calibrated before applying flight limits.')
    if current['BATT_FS_LOW_ACT'] == 0 or current['BATT_FS_CRT_ACT'] == 0:
        raise ProfileError('Low/critical battery actions must be configured before applying flight limits.')
    if current['BATT_FS_LOW_ACT'] != 2 or current['BATT_FS_CRT_ACT'] != 1:
        raise ProfileError('This adapter requires reviewed low-battery RTL and critical-battery LAND actions.')
    for low, critical in (('BATT_LOW_VOLT', 'BATT_CRT_VOLT'), ('BATT_LOW_MAH', 'BATT_CRT_MAH')):
        if current[low] < 0 or current[critical] < 0:
            raise ProfileError('Battery thresholds cannot be negative.')
        if current[low] > 0 and current[critical] > 0 and current[critical] >= current[low]:
            raise ProfileError('Critical battery threshold must be lower than low battery threshold.')
    if any(current[name] > current['BATT_CAPACITY'] for name in ('BATT_LOW_MAH', 'BATT_CRT_MAH')):
        raise ProfileError('Remaining-capacity thresholds exceed configured FC capacity; actual pack capacity still requires verification.')
    if int(current['FENCE_TYPE']) != current['FENCE_TYPE'] or int(current['FS_OPTIONS']) != current['FS_OPTIONS']:
        raise ProfileError('FC bitmask values must be integers.')
    # Clear continuation on RC/GCS loss, keep independent landing/gripper bits.
    options = int(current['FS_OPTIONS']) & ~23
    if legacy:
        return {
            **flight_targets,
            'RTL_SPEED': maximum * 100.0, 'RTL_ALT': rtl_alt * 100.0,
            'FENCE_ALT_MAX': ceiling, 'FENCE_TYPE': int(current['FENCE_TYPE']) | 1,
            'FENCE_ACTION': 1, 'FENCE_ENABLE': 1,
            'FS_THR_ENABLE': 1, 'FS_GCS_ENABLE': 1, 'FS_OPTIONS': options,
        }
    return {
        **flight_targets, 'RTL_SPEED_MS': maximum, 'RTL_ALT_M': rtl_alt,
        'FENCE_ALT_MAX': ceiling, 'FENCE_TYPE': int(current['FENCE_TYPE']) | 1,
        'FENCE_ACTION': 1, 'FENCE_ENABLE': 1,
        'FS_THR_ENABLE': 1, 'FS_GCS_ENABLE': 1, 'FS_OPTIONS': options,
    }


def apply_to_sitl(link, targets, *, system=1, component=1, timeout=3, clock=time.monotonic):
    """Set and independently read back each parameter on an isolated SITL link.

    The function deliberately has a SITL name and must never be called from the
    production gateway. Every call is bounded and rejects mismatched sources.
    """
    for name, wanted in targets.items():
        link.mav.param_set_send(system, component, name.encode('ascii'), float(wanted), 9)
        deadline = clock() + timeout
        accepted = False
        while clock() < deadline:
            packet = link.recv_match(type='PARAM_VALUE', blocking=True, timeout=min(.2, max(0, deadline-clock())))
            if packet is None or packet.get_srcSystem() != system or packet.get_srcComponent() != component:
                continue
            received_name = packet.param_id.decode('ascii', 'ignore') if isinstance(packet.param_id, bytes) else packet.param_id
            if received_name.split('\0')[0] == name and math.isclose(packet.param_value, wanted, rel_tol=0, abs_tol=1e-4):
                accepted = True
                break
        if not accepted:
            raise ProfileError(f'FC did not ACK parameter {name}.')
        link.mav.param_request_read_send(system, component, name.encode('ascii'), -1)
        deadline = clock() + timeout
        verified = False
        while clock() < deadline:
            packet = link.recv_match(type='PARAM_VALUE', blocking=True, timeout=min(.2, max(0, deadline-clock())))
            if packet is None or packet.get_srcSystem() != system or packet.get_srcComponent() != component:
                continue
            received_name = packet.param_id.decode('ascii', 'ignore') if isinstance(packet.param_id, bytes) else packet.param_id
            if received_name.split('\0')[0] == name:
                verified = math.isfinite(packet.param_value) and math.isclose(packet.param_value, wanted, rel_tol=0, abs_tol=1e-4)
                break
        if not verified:
            raise ProfileError(f'FC read-back mismatch for {name}.')
    return True
