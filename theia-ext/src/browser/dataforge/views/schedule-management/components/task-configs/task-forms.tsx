import React from 'react';
import type { DSTaskType } from '../../../../types/dolphinscheduler';
import type { TaskFormProps } from './form-kit';
import {
  ShellForm,
  PythonForm,
  SqlForm,
  ProcedureForm,
  HttpForm,
  JavaForm,
  SubProcessForm,
  DependentForm,
  ConditionsForm,
  SwitchForm
} from './forms-basic';
import {
  DataXForm,
  SeaTunnelForm,
  SqoopForm,
  ChunjunForm,
  DatasyncForm,
  DmsForm,
  HiveCliForm,
  LinkisForm,
  DataFactoryForm,
  RemoteShellForm
} from './forms-data-integration';
import {
  SparkForm,
  FlinkForm,
  MrForm,
  FlinkStreamForm,
  K8sForm,
  EmrForm,
  ZeppelinForm,
  JupyterForm,
  MlflowForm,
  OpenmldbForm,
  DvcForm,
  DinkyForm,
  SagemakerForm,
  KubeflowForm,
  AliyunServerlessSparkForm,
  GrpcForm
} from './forms-compute';

export {
  ShellForm,
  PythonForm,
  SqlForm,
  ProcedureForm,
  HttpForm,
  JavaForm,
  SubProcessForm,
  DependentForm,
  ConditionsForm,
  SwitchForm
} from './forms-basic';
export {
  DataXForm,
  SeaTunnelForm,
  SqoopForm,
  ChunjunForm,
  DatasyncForm,
  DmsForm,
  HiveCliForm,
  LinkisForm,
  DataFactoryForm,
  RemoteShellForm
} from './forms-data-integration';
export {
  SparkForm,
  FlinkForm,
  MrForm,
  FlinkStreamForm,
  K8sForm,
  EmrForm,
  ZeppelinForm,
  JupyterForm,
  MlflowForm,
  OpenmldbForm,
  DvcForm,
  DinkyForm,
  SagemakerForm,
  KubeflowForm,
  AliyunServerlessSparkForm,
  GrpcForm
} from './forms-compute';

export const TASK_FORM_MAP: Record<DSTaskType, React.FC<TaskFormProps<any>>> = {
  SHELL: ShellForm,
  PYTHON: PythonForm,
  SQL: SqlForm,
  PROCEDURE: ProcedureForm,
  DATAX: DataXForm,
  SPARK: SparkForm,
  FLINK: FlinkForm,
  FLINK_STREAM: FlinkStreamForm,
  MR: MrForm,
  HTTP: HttpForm,
  SUB_PROCESS: SubProcessForm,
  DEPENDENT: DependentForm,
  CONDITIONS: ConditionsForm,
  SWITCH: SwitchForm,
  SEATUNNEL: SeaTunnelForm,
  K8S: K8sForm,
  JAVA: JavaForm,
  SQOOP: SqoopForm,
  GRPC: GrpcForm,
  EMR: EmrForm,
  ZEPPELIN: ZeppelinForm,
  JUPYTER: JupyterForm,
  MLFLOW: MlflowForm,
  OPENMLDB: OpenmldbForm,
  DVC: DvcForm,
  DINKY: DinkyForm,
  SAGEMAKER: SagemakerForm,
  CHUNJUN: ChunjunForm,
  HIVECLI: HiveCliForm,
  DMS: DmsForm,
  DATASYNC: DatasyncForm,
  KUBEFLOW: KubeflowForm,
  LINKIS: LinkisForm,
  DATA_FACTORY: DataFactoryForm,
  REMOTESHELL: RemoteShellForm,
  ALIYUN_SERVERLESS_SPARK: AliyunServerlessSparkForm
};
