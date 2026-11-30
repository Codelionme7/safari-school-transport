import type { Coordinates } from '@repo/types';

export interface SyntheticRoute {
  readonly routeId: string;
  readonly label: string;
  readonly waypoints: readonly Coordinates[];
}

/**
 * Purely synthetic closed-loop corridors around Equator/East-Africa test grid.
 * Contains zero real school names, zero real addresses, and zero PII.
 */
export const SYNTHETIC_ROUTES: readonly SyntheticRoute[] = [
  {
    routeId: 'aaaa1111-1111-4111-8111-111111111111',
    label: 'Synthetic Corridor Alpha',
    waypoints: [
      { lat: -1.2921, lng: 36.8219 },
      { lat: -1.2885, lng: 36.8264 },
      { lat: -1.2839, lng: 36.8308 },
      { lat: -1.2798, lng: 36.8272 },
      { lat: -1.2842, lng: 36.8198 },
      { lat: -1.2896, lng: 36.8184 },
    ],
  },
  {
    routeId: 'bbbb2222-2222-4222-8222-222222222222',
    label: 'Synthetic Corridor Beta',
    waypoints: [
      { lat: -1.3005, lng: 36.7982 },
      { lat: -1.2962, lng: 36.8034 },
      { lat: -1.2918, lng: 36.8086 },
      { lat: -1.2951, lng: 36.8141 },
      { lat: -1.3014, lng: 36.8105 },
      { lat: -1.3038, lng: 36.8031 },
    ],
  },
  {
    routeId: 'cccc3333-3333-4333-8333-333333333333',
    label: 'Synthetic Corridor Gamma',
    waypoints: [
      { lat: -1.2695, lng: 36.8045 },
      { lat: -1.2652, lng: 36.8102 },
      { lat: -1.2618, lng: 36.8169 },
      { lat: -1.2674, lng: 36.8214 },
      { lat: -1.2726, lng: 36.8153 },
      { lat: -1.2731, lng: 36.8081 },
    ],
  },
];
