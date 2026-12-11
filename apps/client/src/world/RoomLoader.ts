import { Scene, AbstractMesh, SceneLoader, Tags, type ISceneLoaderProgressEvent } from '@babylonjs/core';
import '@babylonjs/loaders/glTF';
import { assetUrl } from '../config';
import { debugLog } from '../utils/debugLog';

export interface RoomLoadResult {
  rootMesh: AbstractMesh;
  walkableMeshes: AbstractMesh[];
  navMeshes: AbstractMesh[];
  collisionMeshes: AbstractMesh[];
  allMeshes: AbstractMesh[];
}

export class RoomLoader {
  private _scene: Scene;

  private static readonly STATIC_GLB_ROOMS: Record<string, string> = {
    town_square: 'town_square',
    'room-town-square': 'town_square',
  };

  public static hasStaticGlb(roomId: string): boolean {
    return Object.prototype.hasOwnProperty.call(RoomLoader.STATIC_GLB_ROOMS, roomId);
  }

  public static resolveGlbId(roomId: string): string {
    return RoomLoader.STATIC_GLB_ROOMS[roomId] || roomId;
  }

  constructor(scene: Scene) {
    this._scene = scene;
  }

  /**
   * Categorize an array of room meshes according to name prefixes:
   * - "NavMesh_*"   → navigation surface (invisible, not pickable, tagged 'navmesh')
   * - "Walkable_*" or "Floor" → walkable area (pickable, tagged 'walkable')
   * - "Collision_*" → invisible collision geometry (not pickable, tagged 'collision')
   * - All others    → visible geometry (not pickable)
   */
  public processMeshes(allMeshes: AbstractMesh[]): RoomLoadResult {
    const rootMesh = allMeshes[0];
    const walkableMeshes: AbstractMesh[] = [];
    const navMeshes: AbstractMesh[] = [];
    const collisionMeshes: AbstractMesh[] = [];

    for (const mesh of allMeshes) {
      const name = mesh.name;
      const nameLower = name.toLowerCase();
      if (nameLower.startsWith('navmesh_')) {
        mesh.isVisible = false;
        mesh.isPickable = false;
        Tags.AddTagsTo(mesh, 'navmesh');
        navMeshes.push(mesh);
      } else if (nameLower.startsWith('walkable_') || nameLower === 'floor' || nameLower.startsWith('floor_')) {
        Tags.AddTagsTo(mesh, 'walkable');
        mesh.isPickable = true;
        walkableMeshes.push(mesh);
      } else if (nameLower.startsWith('collision_')) {
        mesh.isVisible = false;
        mesh.isPickable = false;
        Tags.AddTagsTo(mesh, 'collision');
        collisionMeshes.push(mesh);
      } else {
        mesh.isPickable = false;
      }
    }

    return { rootMesh, walkableMeshes, navMeshes, collisionMeshes, allMeshes };
  }

  /**
   * Load a room GLB by ID from /assets/rooms/{roomId}.glb.
   */
  public async load(
    roomId: string,
    onProgress?: (event: ISceneLoaderProgressEvent) => void
  ): Promise<RoomLoadResult> {
    const url = assetUrl(`/assets/rooms/${roomId}.glb`);
    debugLog.log(`[RoomLoader] Loading room: ${url}`);

    const result = await SceneLoader.ImportMeshAsync(
      '',
      '',
      url,
      this._scene,
      onProgress
    );

    return this.processMeshes(result.meshes as AbstractMesh[]);
  }

  /**
   * Unload the current room by disposing all tagged meshes.
   * Called by SceneManager before loading a new room.
   */
  public unload(): void {
    const tags = ['walkable', 'navmesh', 'collision'];
    for (const tag of tags) {
      const meshes = this._scene.getMeshesByTags(tag);
      meshes.forEach((m) => m.dispose());
    }
  }
}
