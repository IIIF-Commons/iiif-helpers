import {
  canonicalServiceUrl,
  extractFixedSizeScales,
  fixedSizesFromScales,
  getId,
  getImageServices,
  isLevel0,
} from "@iiif/parser/image-3";
import type {
  ContentResource as ContentResourceV3,
  IIIFExternalWebResource as IIIFExternalWebResourceV3,
  ImageProfile as ImageProfileV3,
  ImageService as ImageServiceV3,
  ImageSize as ImageSizeV3,
  ImageTile as ImageTileV3,
} from "@iiif/parser/presentation-3/types";
import type {
  ContentResource as ContentResourceV4,
  ContentResourceLike as IIIFExternalWebResourceV4,
  ImageProfile as ImageProfileV4,
  ImageService as ImageServiceV4,
  ImageSize as ImageSizeV4,
  ImageTile as ImageTileV4,
} from "@iiif/parser/presentation-4/types";
import { getImageCandidates } from "./get-image-candidates";
import { getImageServerFromId } from "./get-image-server-from-id";
import { imageSizesMatch } from "./image-sizes-match";
import { pickBestFromCandidates } from "./pick-best-from-candidates";
import { sampledTilesToTiles } from "./sampled-tiles-to-tiles";
import type { ImageCandidate, ImageCandidateRequest } from "./types";

type ContentResource = ContentResourceV3 | ContentResourceV4;
type IIIFExternalWebResource = IIIFExternalWebResourceV3 | IIIFExternalWebResourceV4;
type ImageProfile = ImageProfileV3 | ImageProfileV4;
type ImageSize = ImageSizeV3 | ImageSizeV4;
type ImageTile = ImageTileV3 | ImageTileV4;
type ImageService = ImageServiceV3 | ImageServiceV4;

export type ImageServer = {
  root: string;
  server: string | null; // @todo future enhancement (e.g. iipsrv, dlcs)
  sampledId: string;
  verifications: number;
  verified: boolean;
  preLoaded: boolean;
  malformed: boolean;
  result: {
    context: string | string[];
    resourceServiceRatio: number;
    sampledSizes: ImageSize[];
    sizeRatios: number[];
    sampledTiles: ImageTile[];
    sampledProfile: ImageProfile | ImageProfile[];
  };
};

export type ImageServiceRequest = {
  id: string;
  width: number;
  height: number;
  source?: ImageService;
};

type LoadedImageService = ImageService & {
  real: boolean;
};

export type ImageServiceLoaderConfig = {
  verificationsRequired: number;
  approximateServices: boolean;
  enableFetching: boolean;
  disableThrottling: boolean;
};

export class ImageServiceLoader {
  constructor(options: Partial<ImageServiceLoaderConfig> = {}) {
    this.config = Object.assign(this.config, options);
  }

  config: ImageServiceLoaderConfig = {
    verificationsRequired: 1,
    approximateServices: false,
    enableFetching: true,
    disableThrottling: false,
  };

  fetchingCount = 0;
  private readonly pendingFetches = new Map<string, Promise<LoadedImageService>>();

  imageServices: {
    [k: string]: LoadedImageService;
  } = {};

  knownImageServers: {
    [k: string]: ImageServer;
  } = {};

  /**
   * Preload image service
   *
   * This will preload an image service, fetching details and recording the image server that served
   * the request. Based on this it will make a template for predicting other image sources from this
   * server. You can optionally pass in other ids to verify that the prediction is accurate.
   *
   */
  // async preload(id: string, verify?: string[]): Promise<void> {}

  setConfig(config: Partial<ImageServiceLoaderConfig>) {
    Object.assign(this.config, config);
  }

  /**
   * Sample pre-fetched service
   *
   * If you have already fetched an image service, or are creating a viewer that only talks to a single
   * image server and want to avoid calls, you can sample a service up-front. This will allow you to make
   * completely synchronous calls to `loadServiceSync` and avoid any network calls for image services.
   *
   * @param service
   * @param preLoaded Mark this as being pre-loaded (default: true)
   */
  sample(service: ImageService, imageServiceRequest?: ImageServiceRequest, preLoaded = true) {
    const server = getImageServerFromId(getId(service));
    const serviceUrl = canonicalServiceUrl(getId(service));
    const existing = this.knownImageServers[server];

    this.imageServices[serviceUrl] = Object.assign(service, { real: true });

    if (!existing && service.tiles && !isLevel0(service)) {
      // Add new prediction.
      this.knownImageServers[server] = {
        verifications: 0,
        malformed: false,
        root: server,
        preLoaded,
        sampledId: getId(service),
        verified: false,
        server: null,
        result: {
          context: service["@context"] || [],
          sampledProfile: service.profile,
          resourceServiceRatio: imageServiceRequest && service.height ? imageServiceRequest.height / service.height : 1,
          sampledSizes: service.sizes || [],
          sizeRatios: extractFixedSizeScales(service.width as number, service.height as number, service.sizes || []),
          sampledTiles: service.tiles || [],
        },
      };
      return true;
    }

    return this.verify(service as ImageServiceRequest);
  }

  /**
   * Preload an image server
   *
   * Similar to sample, but faster. This will bypass any checks and the logic contained in this implementation
   * allowing you to correct mistakes this implementation might have made.
   *
   * @param server
   * @param forceVerify
   */
  preLoad(server: ImageServer, forceVerify = true) {
    this.knownImageServers[server.root] = server;
    if (forceVerify) {
      this.knownImageServers[server.root]!.malformed = false;
      this.knownImageServers[server.root]!.verifications = this.config.verificationsRequired;
    }
  }

  /**
   * Predict
   *
   * Predicts what the image service will be for a content resource.
   *
   * @param resource
   * @param verify
   * @param force
   */
  predict(resource: ImageServiceRequest, verify = false, force = false): ImageService | null {
    const source = resource?.source;
    const serverId = getImageServerFromId(getId(resource));
    const imageServer = this.knownImageServers[serverId];
    const serviceUrl = canonicalServiceUrl(getId(resource));

    if (this.imageServices[serviceUrl]) {
      return this.imageServices[serviceUrl] || null;
    }

    if (!this.config.approximateServices) {
      return null;
    }

    // No known image server.
    if (
      !imageServer ||
      !imageServer.result ||
      !(source?.height || resource.height) ||
      !(source?.width || resource.width) ||
      (!force && (imageServer.malformed || imageServer.verifications < this.config.verificationsRequired)) ||
      (resource.source && isLevel0(resource.source))
    ) {
      return null;
    }

    if (!this.imageServices[serviceUrl]) {
      this.imageServices[serviceUrl] = {
        "@context": imageServer.result.context,
        "@id": getId(resource),
        id: getId(resource),
        protocol: "http://iiif.io/api/image",
        tiles: source?.tiles || sampledTilesToTiles(resource.width, resource.height, imageServer.result.sampledTiles),
        sizes:
          source?.sizes ||
          fixedSizesFromScales(
            Math.round(resource.width / imageServer.result.resourceServiceRatio),
            Math.round(resource.height / imageServer.result.resourceServiceRatio),
            imageServer.result.sizeRatios
          ),
        profile: source?.profile || imageServer.result.sampledProfile,
        height: source?.height || resource.height,
        width: source?.width || resource.width,
        real: false,
      } as any;
    }

    return this.imageServices[serviceUrl] || null;
  }

  async getThumbnailFromResource(
    unknownResource: ContentResource | undefined,
    request: ImageCandidateRequest,
    dereference = true,
    otherCandidates: ImageCandidate[] = []
  ) {
    const candidates = unknownResource ? await this.getImageCandidates(unknownResource, dereference) : [];

    return pickBestFromCandidates(request, [() => otherCandidates, () => candidates]);
  }

  async getImageCandidates(unknownResource: ContentResource, dereference = true): Promise<ImageCandidate[]> {
    const resource = unknownResource as IIIFExternalWebResource;
    if (dereference && resource && resource.height && resource.width) {
      const imageServices = getImageServices(resource as any);
      for (const service of imageServices) {
        const request: ImageServiceRequest = {
          id: getId(service),
          width: Number(service.width ? service.width : resource.width),
          height: Number(service.height ? service.height : resource.height),
          source: service,
        };
        await this.loadService(request);
      }
    }

    return getImageCandidates(unknownResource, dereference, this);
  }

  /**
   * Verify approximation
   *
   * Given an image service, it will dereference that image service and compare the result with what
   * would have been generated if we used internal guessing.
   *
   * @param resource
   * @return Promise<boolean>
   */
  async verify(resource: ImageServiceRequest): Promise<boolean> {
    const prediction = this.predict(resource, false, true);
    const imageService = await this.fetchService(getId(resource));

    if (!prediction) {
      return false;
    }

    const isValid =
      prediction.height === imageService.height &&
      prediction.width === imageService.width &&
      prediction["@context"] === imageService["@context"] &&
      imageSizesMatch(prediction.sizes || [], imageService.sizes || []);
    // @todo profiles match.

    if (isValid) {
      const serverId = getImageServerFromId(getId(resource));
      const server = this.knownImageServers[serverId];
      if (server) {
        server.verifications += 1;
        if (server.verifications >= this.config.verificationsRequired) {
          server.verified = true;
        }
      }
    }

    return isValid;
  }

  canLoadSync(service: ImageServiceRequest | ImageService | string): boolean {
    const serviceId = typeof service === "string" ? service : getId(service);
    const canonical = canonicalServiceUrl(serviceId);
    if (this.imageServices[canonical]) {
      return true;
    }
    const server = this.knownImageServers[getImageServerFromId(serviceId)];
    return !!(server && !server.malformed && server.verifications >= this.config.verificationsRequired);
  }

  /**
   * Mark image service as malformed
   *
   * If you run into issues requesting images, you can mark an image service as malformed, and it will
   * return you a new one. Future image services will also be requested fresh, and the system will have
   * failed. Report a bug if this happens.
   *
   * @param resource
   */
  async markAsMalformed(resource: ImageServiceRequest): Promise<ImageService> {
    this.knownImageServers[getImageServerFromId(getId(resource))]!.malformed = true;
    return this.loadService(resource, true);
  }

  /**
   * Fetch an image service (use loadService instead)
   *
   * @param serviceId
   * @param forceFresh
   */
  async fetchService(serviceId: string, forceFresh = false): Promise<ImageService & { real: boolean }> {
    const serviceUrl = canonicalServiceUrl(serviceId);
    const service = this.imageServices[serviceUrl];

    if (service && (!forceFresh || service!.real)) {
      return service;
    }

    if (!this.config.enableFetching) {
      throw new Error("Fetching is not enabled");
    }

    const existing = this.pendingFetches.get(serviceUrl);
    if (existing) return existing;

    const pending = this.fetch(serviceUrl)
      .then((response) => response.json() as Promise<ImageService>)
      .then((json) => {
        if (!json.id && json["@id"]) json.id = json["@id"];
        if (json.id !== serviceId) {
          json.id = serviceId;
          if (json["@id"]) json["@id"] = serviceId;
        }
        const loaded = Object.assign(json, { real: true });
        this.imageServices[serviceUrl] = loaded;
        return loaded;
      })
      .finally(() => this.pendingFetches.delete(serviceUrl));
    this.pendingFetches.set(serviceUrl, pending);
    return pending;
  }

  async fetch(input: RequestInfo, init?: RequestInit): Promise<Response> {
    return fetch(input, init);
  }

  /**
   * Load an image service
   *
   * @param resource
   * @param forceFresh
   *
   * @todo make this batched, so only the maximum required can be done at once, to allow
   *       for the prediction engine to kick in.
   */
  async loadService(resource: ImageServiceRequest, forceFresh = false): Promise<ImageService> {
    const id = getId(resource);
    // This is an authoritative request already on the wire. Consumers of the
    // same service should share it without waiting for another throttle slot.
    const pending = this.pendingFetches.get(canonicalServiceUrl(id));
    if (pending) return pending;

    if (!this.config.disableThrottling) {
      let running = true;
      while (running) {
        if (this.fetchingCount >= this.config.verificationsRequired) {
          await new Promise((resolve) => setTimeout(resolve, 500));
        } else {
          running = false;
          break;
        }
      }
    }

    const imageServer = this.knownImageServers[getImageServerFromId(id)];
    if (imageServer && !imageServer.malformed && !forceFresh) {
      // We have a known image server, let wait for it.
      await imageServer.result;
      // We should have a result at this point.
      const service = this.loadServiceSync(resource);
      if (service) {
        return service;
      }
      // Unlikely path, but we will fall through to just load it again.
    }

    this.fetchingCount++;
    // Fetch a real copy of the image service.
    let serviceJson: LoadedImageService;
    try {
      serviceJson = await this.fetchService(id, forceFresh);
    } finally {
      this.fetchingCount--;
    }

    if (serviceJson.real) {
      this.sample(serviceJson, resource);
    }

    return serviceJson;
  }

  /**
   * Load service synchronously
   *
   * If you know that the image service you are
   * @param resource
   */
  loadServiceSync(resource: ImageServiceRequest): ImageService | null {
    const serviceId = canonicalServiceUrl(getId(resource));

    if (this.imageServices[serviceId]) {
      return this.imageServices[serviceId]!;
    }

    if (!this.config.approximateServices) {
      return null;
    }

    // Other-wise we do the magic.
    return this.predict(resource);
  }
}
